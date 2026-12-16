package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Site certificates: one self-signed certificate per domain named in a server_name of
// the connector's nginx configs, one folder per domain so a config only needs the
// domain in its path:
//
//	ssl_certificate     /tmp/mulvcm-certs/proxmox.example.com/fullchain.pem;
//	ssl_certificate_key /tmp/mulvcm-certs/proxmox.example.com/privkey.pem;
//
// They live in the container only: made fresh on every start, and a reload adds the
// ones a new server_name needs. Every certificate also covers the name's subdomains
// (*.example.com sits in /tmp/mulvcm-certs/example.com/).
//
// A server block does not need those two lines at all: writeCertMap puts an http-level
// ssl_certificate in Debian's sites-enabled/ (loaded next to conf.d/) that picks the
// certificate by the name the browser asked for. Lines in a server block win over it.
// nginx loads certificates named by a variable in its worker, at the handshake, so the
// keys belong to the worker's user.

// defaultSite is the folder of the certificate for names no server_name claims.
const defaultSite = "_default"

// nginxUsers are tried in order for the worker's user (Debian's, then nginx.org's).
var nginxUsers = []string{"www-data", "nginx"}

var (
	serverNameRe = regexp.MustCompile(`\bserver_name\s+([^;]+);`)
	commentRe    = regexp.MustCompile(`(?m)#.*$`)
	serverRe     = regexp.MustCompile(`\bserver\s*\{`)
	// "listen 443 ssl;", "listen [::]:8443 ssl http2;", or the old "ssl on;"
	sslRe = regexp.MustCompile(`(?:\blisten\s[^;]*\bssl\b[^;]*;|\bssl\s+on\s*;)`)
)

// tlsServerBlocks returns the body of every server { … } in text that serves TLS: a
// listen with ssl, or ssl on. Plain-http servers need no certificate.
func tlsServerBlocks(text string) []string {
	var out []string
	for _, loc := range serverRe.FindAllStringIndex(text, -1) {
		depth, end := 1, -1
		for i := loc[1]; i < len(text) && end < 0; i++ {
			switch text[i] {
			case '{':
				depth++
			case '}':
				if depth--; depth == 0 {
					end = i
				}
			}
		}
		if end < 0 {
			continue // unbalanced: nginx -t will say so
		}
		if body := text[loc[1]:end]; sslRe.MatchString(body) {
			out = append(out, body)
		}
	}
	return out
}

// siteDomains maps a folder name to the names its certificate covers, from the TLS
// server blocks (listen … ssl) of every *.conf in confDir; plain-http ones get none. Each covers its name and every subdomain of it: example.com/
// holds example.com and *.example.com, whether the config says example.com,
// *.example.com or nginx's .example.com. The catch-all "_", regex (~…) and
// www.example.* names are skipped: a certificate cannot hold those.
func siteDomains(confDir string) map[string][]string {
	files, _ := filepath.Glob(filepath.Join(confDir, "*.conf"))
	sites := map[string][]string{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		var matches [][]string
		for _, block := range tlsServerBlocks(commentRe.ReplaceAllString(string(b), "")) {
			matches = append(matches, serverNameRe.FindAllStringSubmatch(block, -1)...)
		}
		for _, m := range matches {
			for _, n := range strings.Fields(m[1]) {
				n = strings.ToLower(n)
				if n == "_" || strings.HasPrefix(n, "~") || strings.HasSuffix(n, ".*") || n == "" {
					continue
				}
				// every certificate covers its name and the name's subdomains, so a site
				// can grow sub-sites (x.proxmox.example.com) without a new certificate
				folder := strings.TrimPrefix(strings.TrimPrefix(n, "*."), ".")
				want := []string{folder, "*." + folder}
				if net.ParseIP(folder) != nil {
					want = want[:1]
				}
				for _, w := range want {
					if !contains(sites[folder], w) {
						sites[folder] = append(sites[folder], w)
					}
				}
			}
		}
	}
	for folder, names := range sites {
		sort.Strings(names)
		sites[folder] = names
	}
	return sites
}

// issueSiteCerts writes a certificate for every site in confDir under liveDir. With
// onlyMissing, sites that already have one are left alone (a reload); otherwise every
// one is made again (start). Returns the folders written.
func issueSiteCerts(confDir, liveDir string, onlyMissing bool) ([]string, error) {
	var made []string
	folders := siteDomains(confDir)
	keys := make([]string, 0, len(folders))
	for k := range folders {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, folder := range keys {
		dir := filepath.Join(liveDir, folder)
		if onlyMissing {
			if _, err := os.Stat(filepath.Join(dir, "fullchain.pem")); err == nil {
				continue
			}
		}
		if err := writeSelfSigned(dir, folders[folder]); err != nil {
			return made, fmt.Errorf("%s: %v", folder, err)
		}
		made = append(made, folder)
	}
	return made, nil
}

// writeSelfSigned makes a P-256 key and a one-year certificate for names, as
// privkey.pem, cert.pem, chain.pem and fullchain.pem (self-signed: chain = cert).
func writeSelfSigned(dir string, names []string) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return err
	}
	tpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: names[0], Organization: []string{"MulVCM"}},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().AddDate(1, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	for _, n := range names {
		if ip := net.ParseIP(n); ip != nil {
			tpl.IPAddresses = append(tpl.IPAddresses, ip)
		} else {
			tpl.DNSNames = append(tpl.DNSNames, n)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	for name, data := range map[string][]byte{"cert.pem": cert, "chain.pem": cert, "fullchain.pem": cert} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
			return err
		}
	}
	keyFile := filepath.Join(dir, "privkey.pem")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		return err
	}
	// nginx's worker reads it at the handshake (see writeCertMap)
	if os.Geteuid() == 0 {
		for _, name := range nginxUsers {
			if u, err := user.Lookup(name); err == nil {
				var uid, gid int
				fmt.Sscan(u.Uid, &uid)
				fmt.Sscan(u.Gid, &gid)
				return os.Chown(keyFile, uid, gid)
			}
		}
	}
	return nil
}

// writeCertMap writes the http-level include that gives every server block without
// ssl_certificate lines the certificate of the requested name (SNI), and the _default
// one for names nothing claims. Rewritten whole on every start and reload.
func writeCertMap(file, liveDir string, sites map[string][]string) error {
	if _, err := os.Stat(filepath.Join(liveDir, defaultSite, "fullchain.pem")); err != nil {
		if err := writeSelfSigned(filepath.Join(liveDir, defaultSite), []string{"localhost"}); err != nil {
			return err
		}
	}
	folders := make([]string, 0, len(sites))
	for f := range sites {
		if net.ParseIP(f) == nil { // SNI never carries an address
			folders = append(folders, f)
		}
	}
	sort.Strings(folders)
	var b strings.Builder
	b.WriteString("# Written by mulvcm-agent on every start and reload; edits here are lost.\n")
	b.WriteString("# A server block without ssl_certificate lines gets the certificate made for the\n")
	b.WriteString("# name the browser asked for (leading dot = the name and its subdomains).\n")
	for _, v := range []struct{ name, file string }{{"mulvcm_cert", "fullchain.pem"}, {"mulvcm_key", "privkey.pem"}} {
		fmt.Fprintf(&b, "map $ssl_server_name $%s {\n    hostnames;\n    default %s;\n", v.name, filepath.Join(liveDir, defaultSite, v.file))
		for _, f := range folders {
			fmt.Fprintf(&b, "    .%s %s;\n", f, filepath.Join(liveDir, f, v.file))
		}
		b.WriteString("}\n")
	}
	b.WriteString("ssl_certificate     $mulvcm_cert;\nssl_certificate_key $mulvcm_key;\n")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	tmp := file + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

// confSignature changes whenever a *.conf in dir is added, removed or written.
func confSignature(dir string) string {
	files, _ := filepath.Glob(filepath.Join(dir, "*.conf"))
	// stream/*.conf: the TCP/UDP proxies, loaded outside http { }
	more, _ := filepath.Glob(filepath.Join(dir, "stream", "*.conf"))
	files = append(files, more...)
	sort.Strings(files)
	var b strings.Builder
	for _, f := range files {
		if st, err := os.Stat(f); err == nil {
			fmt.Fprintf(&b, "%s|%d|%d\n", f, st.Size(), st.ModTime().UnixNano())
		}
	}
	return b.String()
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
