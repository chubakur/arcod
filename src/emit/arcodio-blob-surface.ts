// B205: the Go kit's half of the blob surface (list, stat, presign). The
// functions live in their own constant so the blob file stays readable: the
// Node twin appends its own constant beside BLOB_SOURCE for the same reason.
export function arcodioBlobSurfaceSource(): string {
  return `
// BlobObject is one entry of a blob listing: the key the body named, its size
// in bytes, and the content type. A listing does not carry the type (S3
// ListObjectsV2 has none), so Type is empty there and BlobStat names it.
type BlobObject struct {
	Key  string
	Size int64
	Type string
}

// BlobPage is one page of a listing. Next is the cursor for the next call and
// is empty on the last page, as next is null in the Node runtime.
type BlobPage struct {
	Items []BlobObject
	Next  string
}

// blobEscape encodes a query value the way SigV4 expects: %20 for a space, not
// the '+' Go's QueryEscape writes.
func blobEscape(value string) string {
	return strings.ReplaceAll(url.QueryEscape(value), "+", "%20")
}

// blobXMLBlocks slices a listing document without an XML decoder: the document
// is small, its shape fixed, and the kit stays free of another import.
func blobXMLBlocks(text, tag string) []string {
	open := "<" + tag + ">"
	close := "</" + tag + ">"
	out := []string{}
	at := 0
	for {
		start := strings.Index(text[at:], open)
		if start < 0 {
			break
		}
		start += at
		end := strings.Index(text[start:], close)
		if end < 0 {
			break
		}
		end += start
		out = append(out, text[start+len(open):end])
		at = end + len(close)
	}
	return out
}

func blobXMLValue(text, tag string) string {
	blocks := blobXMLBlocks(text, tag)
	if len(blocks) == 0 {
		return ""
	}
	return blocks[0]
}

// The reverse of escaping: amp goes last, or a key that really spells lt
// (escaped once more) decodes to a bracket and names nothing.
func blobDecodeXML(value string) string {
	value = strings.ReplaceAll(value, "&lt;", "<")
	value = strings.ReplaceAll(value, "&gt;", ">")
	return strings.ReplaceAll(value, "&amp;", "&")
}

// blobListRequest signs a ListObjectsV2 request. The canonical query string is
// the one the Node client builds, parameters in byte order, so the same list
// call signs identically in both languages.
func (b *blobClient) blobListRequest(prefix string, max int, cursor string) (*http.Response, error) {
	target, err := url.Parse(b.endpoint)
	if err != nil {
		return nil, err
	}
	path := "/" + b.bucket
	parts := []string{}
	if cursor != "" {
		parts = append(parts, "continuation-token="+blobEscape(cursor))
	}
	parts = append(parts, "list-type=2", "max-keys="+strconv.Itoa(max))
	if prefix != "" {
		parts = append(parts, "prefix="+blobEscape(prefix))
	}
	query := strings.Join(parts, "&")
	digest := blobDigest(nil)
	stamp := time.Now().UTC().Format("20060102T150405Z")
	date := stamp[:8]
	canonicalHeaders := "host:" + target.Host + "\\n" +
		"x-amz-content-sha256:" + digest + "\\n" +
		"x-amz-date:" + stamp + "\\n"
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonical := "GET\\n" + path + "\\n" + query + "\\n" + canonicalHeaders + "\\n" + signedHeaders + "\\n" + digest
	scope := date + "/" + b.region + "/s3/aws4_request"
	toSign := "AWS4-HMAC-SHA256\\n" + stamp + "\\n" + scope + "\\n" + blobDigest([]byte(canonical))
	signing := blobMac(blobMac(blobMac(blobMac([]byte("AWS4"+b.secret), date), b.region), "s3"), "aws4_request")
	signature := hex.EncodeToString(blobMac(signing, toSign))
	request, err := http.NewRequest("GET", b.endpoint+path+"?"+query, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("X-Amz-Content-Sha256", digest)
	request.Header.Set("X-Amz-Date", stamp)
	request.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+b.access+"/"+scope+
		", SignedHeaders="+signedHeaders+", Signature="+signature)
	return b.http.Do(request)
}

// BlobList answers one page of the objects under prefix. A caller asks for a
// page because a bucket holds more keys than one response should carry, and
// asks again with Next. The memory driver mirrors the shape with the last key
// as its cursor, so a test never needs a bucket.
func (s *IO) BlobList(prefix string, limit int, cursor string) (BlobPage, error) {
	full := blobKey(prefix)
	max := limit
	if max <= 0 {
		max = 100
	}
	if max > 1000 {
		max = 1000
	}
	client := blobClientFor()
	if client.memory {
		blobMemory.Lock()
		defer blobMemory.Unlock()
		seen := map[string]int64{}
		for key, value := range blobMemory.text {
			if strings.HasPrefix(key, full) && key > cursor {
				seen[key] = int64(len(value))
			}
		}
		for key, value := range blobMemory.bytes {
			if strings.HasPrefix(key, full) && key > cursor {
				seen[key] = int64(len(value))
			}
		}
		keys := make([]string, 0, len(seen))
		for key := range seen {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		page := BlobPage{Items: []BlobObject{}}
		for index, key := range keys {
			if index >= max {
				page.Next = keys[index-1]
				break
			}
			page.Items = append(page.Items, BlobObject{Key: strings.TrimPrefix(key, blobPrefix), Size: seen[key]})
		}
		return page, nil
	}
	if err := client.ensureBucket(); err != nil {
		return BlobPage{}, err
	}
	response, err := client.blobListRequest(full, max, cursor)
	if err != nil {
		return BlobPage{}, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		return BlobPage{}, fmt.Errorf("blob: list %d", response.StatusCode)
	}
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return BlobPage{}, err
	}
	text := string(data)
	page := BlobPage{Items: []BlobObject{}}
	for _, block := range blobXMLBlocks(text, "Contents") {
		key := blobDecodeXML(blobXMLValue(block, "Key"))
		size, parseErr := strconv.ParseInt(blobXMLValue(block, "Size"), 10, 64)
		if parseErr != nil {
			size = 0
		}
		page.Items = append(page.Items, BlobObject{Key: strings.TrimPrefix(key, blobPrefix), Size: size})
	}
	if blobXMLValue(text, "IsTruncated") == "true" {
		page.Next = blobXMLValue(text, "NextContinuationToken")
	}
	return page, nil
}

// BlobStat reads size and type without the bytes: HEAD, not GET.
func (s *IO) BlobStat(key string) (BlobObject, bool, error) {
	key = blobKey(key)
	client := blobClientFor()
	if client.memory {
		blobMemory.Lock()
		defer blobMemory.Unlock()
		if value, found := blobMemory.text[key]; found {
			return BlobObject{Key: strings.TrimPrefix(key, blobPrefix), Size: int64(len(value))}, true, nil
		}
		if value, found := blobMemory.bytes[key]; found {
			return BlobObject{Key: strings.TrimPrefix(key, blobPrefix), Size: int64(len(value))}, true, nil
		}
		return BlobObject{}, false, nil
	}
	response, err := client.send("HEAD", key, nil, "")
	if err != nil {
		return BlobObject{}, false, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		return BlobObject{}, false, nil
	}
	if response.StatusCode >= 300 {
		return BlobObject{}, false, fmt.Errorf("blob: stat %d", response.StatusCode)
	}
	size, parseErr := strconv.ParseInt(response.Header.Get("Content-Length"), 10, 64)
	if parseErr != nil {
		size = 0
	}
	return BlobObject{Key: strings.TrimPrefix(key, blobPrefix), Size: size, Type: response.Header.Get("Content-Type")}, true, nil
}

// BlobSign returns a presigned URL: the body names the key and the method, and
// a browser moves the bytes without the service. A memory driver cannot sign
// anything, and says so instead of returning a URL into a map.
func (s *IO) BlobSign(key, method string, ttlSeconds int) (string, error) {
	client := blobClientFor()
	if client.memory {
		return "", fmt.Errorf("BlobSign needs an S3 bucket; BLOB_DRIVER=memory cannot presign")
	}
	if method == "" {
		method = "GET"
	}
	method = strings.ToUpper(method)
	ttl := ttlSeconds
	if ttl <= 0 {
		ttl = 900
	}
	if ttl > 604800 {
		ttl = 604800
	}
	target, err := url.Parse(client.endpoint)
	if err != nil {
		return "", err
	}
	path := "/" + client.bucket + "/" + blobKey(key)
	stamp := time.Now().UTC().Format("20060102T150405Z")
	date := stamp[:8]
	scope := date + "/" + client.region + "/s3/aws4_request"
	query := "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
		"&X-Amz-Credential=" + blobEscape(client.access+"/"+scope) +
		"&X-Amz-Date=" + stamp +
		"&X-Amz-Expires=" + strconv.Itoa(ttl) +
		"&X-Amz-SignedHeaders=host"
	canonical := method + "\\n" + path + "\\n" + query + "\\n" + "host:" + target.Host + "\\n\\n" + "host" + "\\n" + "UNSIGNED-PAYLOAD"
	toSign := "AWS4-HMAC-SHA256\\n" + stamp + "\\n" + scope + "\\n" + blobDigest([]byte(canonical))
	signing := blobMac(blobMac(blobMac(blobMac([]byte("AWS4"+client.secret), date), client.region), "s3"), "aws4_request")
	signature := hex.EncodeToString(blobMac(signing, toSign))
	return client.endpoint + path + "?" + query + "&X-Amz-Signature=" + signature, nil
}
`;
}
