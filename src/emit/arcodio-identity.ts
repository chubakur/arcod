// The Go identity runtime (B305): bearer tokens are verified locally against
// the provider JWKS, exactly as the Node kit does (emit/identity.ts), so a
// guarded operation answers 401 without an actor and 403 without its role.
export function arcodioIdentitySource(): string {
  return `// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// Identity for the Go kit (B305): a bearer token is verified with RS256
// against the provider JWKS, the keys are cached for five minutes, and the
// verified claims reach the operation body as *Actor.
package arcodio

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type jwkKey struct {
	Kid string \`json:"kid"\`
	Kty string \`json:"kty"\`
	N   string \`json:"n"\`
	E   string \`json:"e"\`
}

var (
	jwksMu   sync.Mutex
	jwksKeys []jwkKey
	jwksAt   time.Time
)

func identityEnv(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

// signingKey returns the RSA public key for kid, refreshing the JWKS when the
// cache is empty or older than five minutes. An unknown kid falls back to the
// first key, as the Node kit does; a wrong key then fails the signature check.
func signingKey(kid string) (*rsa.PublicKey, error) {
	base := strings.TrimRight(identityEnv("KEYCLOAK_URL", "http://keycloak:8080"), "/")
	realm := identityEnv("KEYCLOAK_REALM", "arcod")
	jwksMu.Lock()
	defer jwksMu.Unlock()
	if len(jwksKeys) == 0 || time.Since(jwksAt) > 5*time.Minute {
		url := base + "/realms/" + realm + "/protocol/openid-connect/certs"
		response, err := http.Get(url)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("identity %d %s", response.StatusCode, url)
		}
		var body struct {
			Keys []jwkKey \`json:"keys"\`
		}
		if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
			return nil, err
		}
		jwksKeys = body.Keys
		jwksAt = time.Now()
	}
	var chosen *jwkKey
	for index := range jwksKeys {
		if kid == "" || jwksKeys[index].Kid == kid {
			chosen = &jwksKeys[index]
			break
		}
	}
	if chosen == nil && len(jwksKeys) > 0 {
		chosen = &jwksKeys[0]
	}
	if chosen == nil {
		return nil, errors.New("identity: no signing keys")
	}
	nBytes, err := base64.RawURLEncoding.DecodeString(chosen.N)
	if err != nil {
		return nil, err
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(chosen.E)
	if err != nil {
		return nil, err
	}
	exponent := new(big.Int).SetBytes(eBytes)
	return &rsa.PublicKey{N: new(big.Int).SetBytes(nBytes), E: int(exponent.Int64())}, nil
}

func memoryActor(r *http.Request) *Actor {
	id := r.Header.Get("X-Actor")
	if id == "" {
		return nil
	}
	name := r.Header.Get("X-Actor-Name")
	if name == "" {
		name = id
	}
	return &Actor{
		ID:    id,
		Name:  name,
		Email: r.Header.Get("X-Actor-Email"),
		Admin: r.Header.Get("X-Admin") == "true",
		Roles: []string{},
	}
}

// ActorFromRequest verifies the bearer token on r and returns its actor, or
// nil when the header is absent or the token fails verification. AUTH_DRIVER=
// memory reads the X-Actor headers, matching the Node kit's test driver.
func ActorFromRequest(r *http.Request) *Actor {
	if os.Getenv("AUTH_DRIVER") == "memory" {
		return memoryActor(r)
	}
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		return nil
	}
	parts := strings.Split(header[7:], ".")
	if len(parts) != 3 {
		return nil
	}
	headBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil
	}
	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil
	}
	var head struct {
		Alg string \`json:"alg"\`
		Kid string \`json:"kid"\`
	}
	var claims struct {
		Sub               string  \`json:"sub"\`
		PreferredUsername string  \`json:"preferred_username"\`
		Email             string  \`json:"email"\`
		Exp               float64 \`json:"exp"\`
		RealmAccess       struct {
			Roles []string \`json:"roles"\`
		} \`json:"realm_access"\`
	}
	if json.Unmarshal(headBytes, &head) != nil || json.Unmarshal(claimsBytes, &claims) != nil {
		return nil
	}
	if head.Alg != "" && head.Alg != "RS256" {
		return nil
	}
	key, err := signingKey(head.Kid)
	if err != nil {
		return nil
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature) != nil {
		return nil
	}
	if claims.Exp != 0 && int64(claims.Exp*1000) <= time.Now().UnixMilli() {
		return nil
	}
	roles := claims.RealmAccess.Roles
	if roles == nil {
		roles = []string{}
	}
	name := claims.PreferredUsername
	if name == "" {
		name = claims.Email
	}
	if name == "" {
		name = claims.Sub
	}
	admin := false
	adminRole := identityEnv("KEYCLOAK_ADMIN_ROLE", "admin")
	for _, role := range roles {
		if role == adminRole {
			admin = true
			break
		}
	}
	return &Actor{
		ID:    claims.Sub,
		Name:  name,
		Email: claims.Email,
		Admin: admin,
		Roles: roles,
	}
}

// LoadRecord reads a record by id from the bound store, the way Node's io.load
// does; an owner guard uses it before the body runs (B305).
func (io *IO) LoadRecord(key string) (any, bool, error) {
	if io == nil || io.KV == nil {
		return nil, false, nil
	}
	return io.KV.GetValue(key)
}
`;
}
