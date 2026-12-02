package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"unicode/utf8"
)

const (
	maxEntries    = 100000
	maxPathBytes  = 4096
	maxFileBytes  = 128 * 1024 * 1024
	maxRootfsBytes = 512 * 1024 * 1024
	regularMode   = 0100000
	directoryMode = 0040000
	symlinkMode   = 0120000
)

type rootEntry struct {
	name       string
	kind       byte
	mode       uint32
	data       []byte
	linkTarget string
}

func main() {
	archivePath := flag.String("archive", "", "flattened Docker export tar")
	initPath := flag.String("init", "", "static Linux arm64 guest init")
	outputPath := flag.String("output", "", "compressed initramfs output")
	flag.Parse()
	if *archivePath == "" || *initPath == "" || *outputPath == "" || flag.NArg() != 0 {
		fatal(errors.New("usage: prepare --archive ROOTFS.tar --init GUEST_INIT --output INITRAMFS.gz"))
	}
	entries, totalBytes, err := readRootfs(*archivePath)
	if err != nil {
		fatal(err)
	}
	if err = validateRequired(entries); err != nil {
		fatal(err)
	}
	rootfsSHA, err := canonicalRootfsSHA256(entries)
	if err != nil {
		fatal(err)
	}
	if err = writeInitramfs(*outputPath, *initPath, entries); err != nil {
		fatal(err)
	}
	fmt.Printf("{\"entries\":%d,\"rootfsBytes\":%d,\"rootfsSHA256\":%q}\n", len(entries), totalBytes, rootfsSHA)
}

func canonicalRootfsSHA256(entries map[string]*rootEntry) (string, error) {
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	sort.Strings(names)
	hash := sha256.New()
	if _, err := io.WriteString(hash, "aboiteau-rootfs-v1\x00"); err != nil {
		return "", err
	}
	writeUint32 := func(value uint32) error {
		var encoded [4]byte
		binary.BigEndian.PutUint32(encoded[:], value)
		_, err := hash.Write(encoded[:])
		return err
	}
	writeUint64 := func(value uint64) error {
		var encoded [8]byte
		binary.BigEndian.PutUint64(encoded[:], value)
		_, err := hash.Write(encoded[:])
		return err
	}
	for _, name := range names {
		entry := entries[name]
		if len(name) > maxPathBytes {
			return "", errors.New("rootfs canonical path exceeds bound")
		}
		if err := writeUint32(uint32(len(name))); err != nil {
			return "", err
		}
		if _, err := io.WriteString(hash, name); err != nil {
			return "", err
		}
		if _, err := hash.Write([]byte{entry.kind}); err != nil {
			return "", err
		}
		if err := writeUint32(entry.mode); err != nil {
			return "", err
		}
		body := entry.data
		if entry.kind == tar.TypeSymlink {
			body = []byte(entry.linkTarget)
		}
		if err := writeUint64(uint64(len(body))); err != nil {
			return "", err
		}
		if _, err := hash.Write(body); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func cleanName(raw string) (string, error) {
	if raw == "." || raw == "./" {
		return "", nil
	}
	if raw == "" || strings.HasPrefix(raw, "/") || strings.ContainsAny(raw, "\\\x00") || !utf8.ValidString(raw) {
		return "", errors.New("archive contains an unsafe path")
	}
	name := strings.TrimSuffix(raw, "/")
	if len(name) == 0 || len(name) > maxPathBytes {
		return "", errors.New("archive path exceeds bounds")
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." || len(part) > 255 {
			return "", errors.New("archive contains a path alias")
		}
		for _, character := range part {
			if character < 0x20 || character == 0x7f {
				return "", errors.New("archive path contains a control character")
			}
		}
	}
	return name, nil
}

func safeLink(name, target string) bool {
	if target == "" || strings.ContainsAny(target, "\\\x00") || !utf8.ValidString(target) {
		return false
	}
	var resolved []string
	if !strings.HasPrefix(target, "/") {
		parent := path.Dir(name)
		if parent != "." {
			resolved = strings.Split(parent, "/")
		}
	}
	for _, part := range strings.Split(target, "/") {
		switch part {
		case "", ".":
		case "..":
			if len(resolved) == 0 {
				return false
			}
			resolved = resolved[:len(resolved)-1]
		default:
			for _, character := range part {
				if character < 0x20 || character == 0x7f {
					return false
				}
			}
			resolved = append(resolved, part)
		}
	}
	return true
}

func readRootfs(filename string) (map[string]*rootEntry, int64, error) {
	file, err := os.Open(filename)
	if err != nil {
		return nil, 0, err
	}
	defer file.Close()
	entries := make(map[string]*rootEntry)
	reader := tar.NewReader(file)
	var total int64
	for {
		header, nextErr := reader.Next()
		if nextErr == io.EOF {
			break
		}
		if nextErr != nil {
			return nil, 0, errors.New("rootfs archive is malformed")
		}
		name, nameErr := cleanName(header.Name)
		if nameErr != nil {
			return nil, 0, nameErr
		}
		if name == "" {
			continue
		}
		base := path.Base(name)
		if strings.HasPrefix(base, ".wh.") {
			return nil, 0, errors.New("flattened rootfs contains overlay whiteouts")
		}
		if len(entries) >= maxEntries {
			return nil, 0, errors.New("rootfs entry count exceeds bound")
		}
		if previous, exists := entries[name]; exists {
			if header.Typeflag == tar.TypeDir && previous.kind == tar.TypeDir {
				continue
			}
			return nil, 0, errors.New("rootfs archive repeats a path")
		}
		entry := &rootEntry{name: name, mode: uint32(header.Mode) & 0777}
		switch header.Typeflag {
		case tar.TypeDir:
			entry.kind = tar.TypeDir
		case tar.TypeReg, tar.TypeRegA:
			if header.Size < 0 || header.Size > maxFileBytes || total+header.Size > maxRootfsBytes {
				return nil, 0, errors.New("rootfs file bytes exceed bound")
			}
			entry.kind = tar.TypeReg
			entry.data, err = io.ReadAll(io.LimitReader(reader, header.Size+1))
			if err != nil || int64(len(entry.data)) != header.Size {
				return nil, 0, errors.New("rootfs file body is truncated")
			}
			total += header.Size
		case tar.TypeSymlink:
			if !safeLink(name, header.Linkname) {
				return nil, 0, errors.New("rootfs symlink escapes or is malformed")
			}
			entry.kind, entry.linkTarget = tar.TypeSymlink, header.Linkname
		case tar.TypeLink:
			entry.kind, entry.linkTarget = tar.TypeLink, header.Linkname
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName, tar.TypeGNULongLink:
			return nil, 0, errors.New("rootfs archive extensions are not normalized")
		default:
			return nil, 0, fmt.Errorf("rootfs has unsupported entry type at %s", name)
		}
		entries[name] = entry
	}
	if len(entries) == 0 {
		return nil, 0, errors.New("rootfs archive is empty")
	}
	if err = resolveHardlinks(entries); err != nil {
		return nil, 0, err
	}
	if err = addParents(entries); err != nil {
		return nil, 0, err
	}
	for _, entry := range entries {
		if entry.kind == tar.TypeSymlink && !safeLink(entry.name, entry.linkTarget) {
			return nil, 0, errors.New("rootfs symlink escaped after normalization")
		}
	}
	if total > maxRootfsBytes {
		return nil, 0, errors.New("rootfs byte count exceeds bound")
	}
	return entries, total, nil
}

func resolveHardlinks(entries map[string]*rootEntry) error {
	for _, entry := range entries {
		if entry.kind != tar.TypeLink {
			continue
		}
		target, err := cleanName(entry.linkTarget)
		if err != nil || target == "" || target == entry.name {
			return errors.New("rootfs hard link target is invalid")
		}
		source := entries[target]
		if source == nil || source.kind != tar.TypeReg {
			return errors.New("rootfs hard link target is missing or not regular")
		}
		entry.kind, entry.data = tar.TypeReg, source.data
		if len(entry.data) > 0 {
			if int64(len(entry.data)) > maxRootfsBytes {
				return errors.New("rootfs hard link exceeds byte bound")
			}
		}
	}
	return nil
}

func addParents(entries map[string]*rootEntry) error {
	for name, entry := range entries {
		for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
			if existing := entries[parent]; existing != nil {
				if existing.kind != tar.TypeDir {
					return errors.New("rootfs path descends through a non-directory")
				}
				continue
			}
			entries[parent] = &rootEntry{name: parent, kind: tar.TypeDir, mode: 0755}
			if len(entries) > maxEntries {
				return errors.New("rootfs directory count exceeds bound")
			}
		}
		if entry.kind == tar.TypeDir && strings.HasPrefix(path.Base(name), ".wh.") {
			return errors.New("rootfs directory is a whiteout")
		}
	}
	for _, required := range []string{"rootfs", "rootfs/dev", "rootfs/proc", "rootfs/sys", "rootfs/tmp", "rootfs/workspace", "rootfs/run"} {
		name := strings.TrimPrefix(required, "rootfs/")
		if required == "rootfs" {
			continue
		}
		if current := entries[name]; current != nil && current.kind != tar.TypeDir {
			return errors.New("required mount path is not a directory")
		}
		if entries[name] == nil {
			entries[name] = &rootEntry{name: name, kind: tar.TypeDir, mode: 0755}
		}
	}
	for _, entry := range entries {
		if entry.kind != tar.TypeDir {
			continue
		}
		for child := range entries {
			if strings.HasPrefix(child, entry.name+"/") && strings.Contains(strings.TrimPrefix(child, entry.name+"/"), "/") {
				continue
			}
			if strings.HasPrefix(child, entry.name+"/") {
				next := strings.SplitN(strings.TrimPrefix(child, entry.name+"/"), "/", 2)[0]
				if candidate := entries[entry.name+"/"+next]; candidate != nil && candidate.kind != tar.TypeDir && child != candidate.name {
					return errors.New("rootfs directory/file prefix collision")
				}
			}
		}
	}
	return nil
}

func validateRequired(entries map[string]*rootEntry) error {
	for _, name := range []string{
		"usr/local/bin/bun", "opt/aboiteau-check/bunfig.toml",
		"opt/aboiteau-check/runtime/check/bootstrap.ts", "opt/aboiteau-check/src/workspace-check-snapshot.ts",
	} {
		entry := entries[name]
		if entry == nil || entry.kind != tar.TypeReg {
			return fmt.Errorf("pinned checker rootfs is missing %s", name)
		}
		if name == "usr/local/bin/bun" && entry.mode&0111 == 0 {
			return errors.New("pinned Bun binary is not executable")
		}
	}
	return nil
}

func writeInitramfs(output, initBinary string, entries map[string]*rootEntry) error {
	initData, err := os.ReadFile(initBinary)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	compressor, err := gzip.NewWriterLevel(file, gzip.BestSpeed)
	if err != nil {
		_ = file.Close()
		return err
	}
	writer := &cpioWriter{writer: compressor}
	if err = writer.entry("init", regularMode|0755, initData); err != nil {
		return closeAll(compressor, file, err)
	}
	if err = writer.entry("rootfs", directoryMode|0755, nil); err != nil {
		return closeAll(compressor, file, err)
	}
	all := make([]*rootEntry, 0, len(entries))
	for _, entry := range entries {
		all = append(all, entry)
	}
	sort.Slice(all, func(i, j int) bool {
		return all[i].name < all[j].name
	})
	emitted := map[string]byte{"rootfs": tar.TypeDir}
	for _, entry := range all {
		for parent := path.Dir(entry.name); parent != "."; parent = path.Dir(parent) {
			if emitted[parent] != tar.TypeDir {
				return closeAll(compressor, file, fmt.Errorf("initramfs parent is not emitted as a directory: %s", parent))
			}
		}
		name := "rootfs/" + entry.name
		switch entry.kind {
		case tar.TypeDir:
			err = writer.entry(name, directoryMode|(entry.mode&0777), nil)
		case tar.TypeReg:
			err = writer.entry(name, regularMode|(entry.mode&0777), entry.data)
		case tar.TypeSymlink:
			err = writer.entry(name, symlinkMode|0777, []byte(entry.linkTarget))
		default:
			err = fmt.Errorf("unexpected rootfs entry kind at %s", entry.name)
		}
		if err != nil {
			return closeAll(compressor, file, err)
		}
		emitted[entry.name] = entry.kind
	}
	if err = writer.entry("TRAILER!!!", 0, nil); err != nil {
		return closeAll(compressor, file, err)
	}
	if err = compressor.Close(); err != nil {
		_ = file.Close()
		return err
	}
	if err = file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func closeAll(compressor *gzip.Writer, file *os.File, cause error) error {
	_ = compressor.Close()
	_ = file.Close()
	return cause
}

type cpioWriter struct {
	writer io.Writer
	inode  uint32
}

func (c *cpioWriter) entry(name string, mode uint32, data []byte) error {
	if len(name) == 0 || len(name) > maxPathBytes+8 || strings.ContainsRune(name, 0) {
		return errors.New("initramfs path is invalid")
	}
	c.inode++
	values := []uint32{c.inode, mode, 0, 0, 1, 0, uint32(len(data)), 0, 0, 0, 0, uint32(len(name) + 1), 0}
	header := "070701"
	for _, value := range values {
		header += fmt.Sprintf("%08x", value)
	}
	if _, err := io.WriteString(c.writer, header); err != nil {
		return err
	}
	if _, err := io.WriteString(c.writer, name+"\x00"); err != nil {
		return err
	}
	if err := pad4(c.writer, len(header)+len(name)+1); err != nil {
		return err
	}
	if len(data) > 0 {
		if _, err := c.writer.Write(data); err != nil {
			return err
		}
	}
	return pad4(c.writer, len(data))
}

func pad4(writer io.Writer, length int) error {
	padding := (4 - length%4) % 4
	if padding == 0 {
		return nil
	}
	_, err := writer.Write(make([]byte, padding))
	return err
}

