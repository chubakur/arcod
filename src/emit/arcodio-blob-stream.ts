// B274: streaming blob verbs for the Go kit. Kept beside arcodio-blob.ts so
// the multipart code stays readable; the same package, appended to blob.go.
export const ARCODIO_BLOB_STREAM_SOURCE = `// B274: the streaming half of the blob kit. A body hands BlobPutStream any
// io.Reader and opens an object with BlobOpen; the put uploads through an S3
// multipart upload one 8 MiB part at a time, so the object never sits in
// memory whole, and the read hands back the response body, which the caller
// closes.

const blobPartSize = 8 * 1024 * 1024

// blobTextField reads the one element of a small XML answer without an XML
// parser, as the listing does: the document is a single known tag.
func blobTextField(document, open, close string) (string, bool) {
	start := strings.Index(document, open)
	if start < 0 {
		return "", false
	}
	start += len(open)
	end := strings.Index(document[start:], close)
	if end < 0 {
		return "", false
	}
	return document[start : start+end], true
}

// BlobPutStream writes an object whose size the caller does not know up front.
// The 8 MiB buffer is the whole cost: memory does not grow with the object.
func (s *IO) BlobPutStream(key string, source io.Reader, contentType string) error {
	key = blobKey(key)
	client := blobClientFor()
	if client.memory {
		data, err := io.ReadAll(source)
		if err != nil {
			return err
		}
		blobMemory.Lock()
		defer blobMemory.Unlock()
		blobMemory.bytes[key] = data
		return nil
	}
	if err := client.ensureBucket(); err != nil {
		return err
	}
	initiated, err := client.send("POST", key, nil, "", "uploads=")
	if err != nil {
		return err
	}
	document, readErr := io.ReadAll(initiated.Body)
	initiated.Body.Close()
	if readErr != nil {
		return readErr
	}
	if initiated.StatusCode >= 300 {
		return fmt.Errorf("blob: multipart %d", initiated.StatusCode)
	}
	uploadID, found := blobTextField(string(document), "<UploadId>", "</UploadId>")
	if !found {
		return fmt.Errorf("blob: multipart upload id missing")
	}
	abort := func() {
		response, err := client.send("DELETE", key, nil, "", "uploadId="+url.QueryEscape(uploadID))
		if err == nil {
			response.Body.Close()
		}
	}
	parts := make([]string, 0, 4)
	number := 0
	buffer := make([]byte, blobPartSize)
	for {
		n, readErr := io.ReadFull(source, buffer)
		if n > 0 {
			number++
			query := fmt.Sprintf("partNumber=%d&uploadId=%s", number, url.QueryEscape(uploadID))
			part, err := client.send("PUT", key, buffer[:n], blobType(contentType), query)
			if err != nil {
				abort()
				return err
			}
			etag := part.Header.Get("ETag")
			part.Body.Close()
			if part.StatusCode >= 300 {
				abort()
				return fmt.Errorf("blob: part %d", part.StatusCode)
			}
			parts = append(parts, fmt.Sprintf("<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>", number, etag))
		}
		if readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
			break
		}
		if readErr != nil {
			abort()
			return readErr
		}
	}
	// An empty source has no part: abort and store the empty object the way
	// BlobPutBytes does, so the key still exists.
	if len(parts) == 0 {
		abort()
		response, err := client.send("PUT", key, []byte{}, blobType(contentType))
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode >= 300 {
			return fmt.Errorf("blob: put %d", response.StatusCode)
		}
		return nil
	}
	xml := "<CompleteMultipartUpload>" + strings.Join(parts, "") + "</CompleteMultipartUpload>"
	done, err := client.send("POST", key, []byte(xml), "application/xml", "uploadId="+url.QueryEscape(uploadID))
	if err != nil {
		return err
	}
	defer done.Body.Close()
	if done.StatusCode >= 300 {
		return fmt.Errorf("blob: complete %d", done.StatusCode)
	}
	return nil
}

// BlobOpen answers an object as a stream; found is false for a missing key.
// The caller closes the reader, as with any http body.
func (s *IO) BlobOpen(key string) (io.ReadCloser, bool, error) {
	key = blobKey(key)
	client := blobClientFor()
	if client.memory {
		blobMemory.Lock()
		defer blobMemory.Unlock()
		value, found := blobMemory.bytes[key]
		if !found {
			return nil, false, nil
		}
		copyOf := make([]byte, len(value))
		copy(copyOf, value)
		return io.NopCloser(bytes.NewReader(copyOf)), true, nil
	}
	response, err := client.send("GET", key, nil, "")
	if err != nil {
		return nil, false, err
	}
	if response.StatusCode == http.StatusNotFound {
		response.Body.Close()
		return nil, false, nil
	}
	if response.StatusCode >= 300 {
		response.Body.Close()
		return nil, false, fmt.Errorf("blob: get %d", response.StatusCode)
	}
	return response.Body, true, nil
}
`;
