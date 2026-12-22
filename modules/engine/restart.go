package main

// The player on Vega refuses to seek in Matroska files that it streams. This
// file offers the same movie starting at another point instead: the original
// headers followed by the original data from a nearby key frame on.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	idEBML                = 0x1A45DFA3
	idSegment             = 0x18538067
	idSeekHead            = 0x114D9B74
	idSeek                = 0x4DBB
	idSeekID              = 0x53AB
	idSeekPosition        = 0x53AC
	idInfo                = 0x1549A966
	idTimestampScale      = 0x2AD7B1
	idDuration            = 0x4489
	idTracks              = 0x1654AE6B
	idTrackEntry          = 0xAE
	idTrackNumber         = 0xD7
	idTrackType           = 0x83
	idFlagDefault         = 0x88
	idCodecID             = 0x86
	idName                = 0x536E
	idLanguage            = 0x22B59C
	idLanguageBCP47       = 0x22B59D
	idCues                = 0x1C53BB6B
	idCuePoint            = 0xBB
	idCueTime             = 0xB3
	idCueTrackPositions   = 0xB7
	idCueTrack            = 0xF7
	idCueClusterPosition  = 0xF1
	idCueRelativePosition = 0xF0
	idCluster             = 0x1F43B675
	idTimestamp           = 0xE7
	idSimpleBlock         = 0xA3
	idBlockGroup          = 0xA0
	idBlock               = 0xA1
	idReferenceBlock      = 0xFB
	idCRC32               = 0xBF
	idVoid                = 0xEC

	maxHeader = 32 << 20
)

var (
	errNotMatroska = errors.New("not a Matroska file")
	errNoRanges    = errors.New("the source cannot be read from the middle")
	errDamaged     = errors.New("the file structure could not be read")
	errNoKeyFrame  = errors.New("no starting point was found")
)

// element reads an element header. The size is -1 when the file leaves it open.
func element(b []byte) (id uint32, size int64, head int, ok bool) {
	if len(b) == 0 || b[0] < 0x10 {
		return
	}
	n := 1
	for mask := byte(0x80); b[0]&mask == 0; mask >>= 1 {
		n++
	}
	if len(b) <= n || b[n] == 0 {
		return
	}
	for _, c := range b[:n] {
		id = id<<8 | uint32(c)
	}
	m, mask := 1, byte(0x80)
	for b[n]&mask == 0 {
		m++
		mask >>= 1
	}
	if len(b) < n+m {
		return 0, 0, 0, false
	}
	size = int64(b[n] &^ mask)
	open := b[n]&^mask == mask-1
	for _, c := range b[n+1 : n+m] {
		size = size<<8 | int64(c)
		open = open && c == 0xFF
	}
	if open {
		size = -1
	}
	return id, size, n + m, true
}

// children calls visit with each complete element in b.
func children(b []byte, visit func(id uint32, at int, body []byte)) {
	for pos := 0; pos < len(b); {
		id, size, head, ok := element(b[pos:])
		if !ok || size < 0 || size > int64(len(b)-pos-head) {
			return
		}
		visit(id, pos, b[pos+head:pos+head+int(size)])
		pos += head + int(size)
	}
}

func number(b []byte) (n uint64) {
	for _, c := range b {
		n = n<<8 | uint64(c)
	}
	return
}

func float(b []byte) float64 {
	switch len(b) {
	case 4:
		return float64(math.Float32frombits(binary.BigEndian.Uint32(b)))
	case 8:
		return math.Float64frombits(binary.BigEndian.Uint64(b))
	}
	return 0
}

var web = &http.Client{Transport: &http.Transport{
	DialContext:           (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
	TLSHandshakeTimeout:   10 * time.Second,
	ResponseHeaderTimeout: 20 * time.Second,
	IdleConnTimeout:       30 * time.Second,
	DisableCompression:    true,
	// One long download is simplest for servers over HTTP/1.1.
	TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{},
}}

var contentRange = regexp.MustCompile(`^bytes (\d+)-\d+/(\d+)$`)

type remote struct {
	address string
	mu      sync.Mutex
	direct  string // where the address led, to ask for each part only once
	size    int64
}

// open starts reading at offset; an end below zero means up to the last byte.
func (r *remote) open(ctx context.Context, offset, end int64) (io.ReadCloser, error) {
	r.mu.Lock()
	direct := r.direct
	r.mu.Unlock()
	if direct != "" {
		if body, err := r.request(ctx, direct, offset, end); err == nil {
			return body, nil
		}
	}
	return r.request(ctx, r.address, offset, end)
}

func (r *remote) request(ctx context.Context, address string, offset, end int64) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", address, nil)
	if err != nil {
		return nil, errors.New("the address could not be opened")
	}
	span := "bytes=" + strconv.FormatInt(offset, 10) + "-"
	if end >= 0 {
		span += strconv.FormatInt(end-1, 10)
	}
	req.Header.Set("Range", span)
	req.Header.Set("User-Agent", "StremioVega")
	resp, err := web.Do(req)
	if err != nil {
		// The address can hold a private key, so it must not reach a message.
		return nil, errors.New("the source could not be reached")
	}
	found := contentRange.FindStringSubmatch(resp.Header.Get("Content-Range"))
	if resp.StatusCode != http.StatusPartialContent || found == nil || found[1] != strconv.FormatInt(offset, 10) {
		resp.Body.Close()
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("the source answered %d", resp.StatusCode)
		}
		return nil, errNoRanges
	}
	size, _ := strconv.ParseInt(found[2], 10, 64)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.size != 0 && r.size != size {
		resp.Body.Close()
		return nil, errors.New("the source changed")
	}
	r.size, r.direct = size, resp.Request.URL.String()
	return resp.Body, nil
}

// window reads small pieces of the source without a request for each of them.
type window struct {
	ctx  context.Context
	src  *remote
	step int64
	off  int64
	data []byte
}

// peek returns up to n bytes at pos; fewer only at the end of the file.
func (w *window) peek(pos, n int64) ([]byte, error) {
	if pos < 0 || n > maxHeader {
		return nil, errDamaged
	}
	if pos < w.off || pos+n > w.off+int64(len(w.data)) {
		if w.src.size > 0 && pos >= w.src.size {
			return nil, io.EOF
		}
		length := max(n, w.step)
		if w.src.size > 0 {
			length = min(length, w.src.size-pos)
		}
		body, err := w.src.open(w.ctx, pos, pos+length)
		if err != nil {
			return nil, err
		}
		defer body.Close()
		data, err := io.ReadAll(io.LimitReader(body, length))
		if err != nil {
			return nil, errors.New("the source stopped answering")
		}
		w.off, w.data = pos, data
	}
	from := pos - w.off
	return w.data[from:min(from+n, int64(len(w.data)))], nil
}

// whole returns the full element at pos, header included.
func (w *window) whole(pos int64) (raw []byte, head int, err error) {
	b, err := w.peek(pos, 12)
	if err != nil {
		return nil, 0, err
	}
	_, size, head, ok := element(b)
	if !ok || size < 0 {
		return nil, 0, errDamaged
	}
	raw, err = w.peek(pos, int64(head)+size)
	if err == nil && int64(len(raw)) != int64(head)+size {
		err = errDamaged
	}
	return bytes.Clone(raw), head, err
}

type cue struct {
	time    uint64
	cluster int64
	inner   int64 // the block inside the cluster, or -1 if not told
}

type movie struct {
	src      *remote
	ebml     []byte
	info     []byte
	tracks   []byte
	scale    float64 // seconds in one tick
	duration float64 // ticks
	video    uint64
	audio    []audioTrack
	data     int64 // where the positions inside the file count from
	end      int64
	first    int64 // the first cluster
	start    uint64
	cues     []cue
}

func load(ctx context.Context, address string) (*movie, error) {
	m := &movie{src: &remote{address: address}, scale: 0.001}
	w := &window{ctx: ctx, src: m.src, step: 256 << 10}
	ebml, _, err := w.whole(0)
	if err == errDamaged {
		return nil, errNotMatroska
	}
	if err != nil {
		return nil, err
	}
	if id, _, _, _ := element(ebml); id != idEBML {
		return nil, errNotMatroska
	}
	m.ebml = ebml
	b, err := w.peek(int64(len(ebml)), 12)
	if err != nil {
		return nil, err
	}
	id, size, head, ok := element(b)
	if !ok || id != idSegment {
		return nil, errDamaged
	}
	m.data = int64(len(ebml) + head)
	m.end = m.src.size
	if size >= 0 {
		m.end = min(m.end, m.data+size)
	}
	index := int64(0)
	for pos := m.data; m.first == 0; {
		b, err := w.peek(pos, 12)
		if err != nil {
			return nil, errDamaged
		}
		id, size, head, ok := element(b)
		if !ok {
			return nil, errDamaged
		}
		if id == idCluster {
			m.first = pos
			break
		}
		if size < 0 {
			return nil, errDamaged
		}
		switch id {
		case idSeekHead, idInfo, idTracks, idCues:
			raw, head, err := w.whole(pos)
			if err != nil {
				return nil, err
			}
			switch id {
			case idSeekHead:
				if at := lookup(raw[head:], idCues); at >= 0 {
					index = m.data + at
				} else if at := lookup(raw[head:], idSeekHead); at >= 0 && index == 0 {
					index = m.data + at
				}
			case idInfo:
				m.info = raw
			case idTracks:
				m.tracks = raw
			case idCues:
				m.cues = raw2cues(raw[head:], m)
			}
		}
		pos += int64(head) + size
	}
	if m.info == nil || m.tracks == nil {
		return nil, errDamaged
	}
	_, _, head, _ = element(m.info)
	children(m.info[head:], func(id uint32, _ int, body []byte) {
		switch id {
		case idTimestampScale:
			if n := number(body); n > 0 {
				m.scale = float64(n) / 1e9
			}
		case idDuration:
			m.duration = float(body)
		}
	})
	_, _, head, _ = element(m.tracks)
	children(m.tracks[head:], func(id uint32, _ int, track []byte) {
		if id != idTrackEntry {
			return
		}
		var n, kind uint64
		var language, bcp47, name, codec string
		text := func(b []byte) string { return strings.TrimRight(string(b), "\x00") }
		children(track, func(id uint32, _ int, body []byte) {
			switch id {
			case idTrackNumber:
				n = number(body)
			case idTrackType:
				kind = number(body)
			case idLanguage:
				language = text(body)
			case idLanguageBCP47:
				bcp47 = text(body)
			case idName:
				name = text(body)
			case idCodecID:
				codec = text(body)
			}
		})
		switch {
		case kind == 1 && m.video == 0:
			m.video = n
		case kind == 2 && n > 0:
			if bcp47 != "" {
				language = bcp47
			} else if language == "" {
				language = "eng" // what Matroska means when it says nothing
			}
			m.audio = append(m.audio, audioTrack{n, language, name, codec})
		}
	})
	if m.video == 0 {
		return nil, errDamaged
	}
	if c, err := m.cluster(w, m.first); err == nil {
		m.start = c.time
	}
	// An index at the end of the file is found through one or two references.
	for i := 0; i < 2 && index > 0 && m.cues == nil; i++ {
		raw, head, err := w.whole(index)
		if err != nil {
			break
		}
		id, _, _, _ := element(raw)
		index = 0
		switch id {
		case idCues:
			m.cues = raw2cues(raw[head:], m)
		case idSeekHead:
			if at := lookup(raw[head:], idCues); at >= 0 {
				index = m.data + at
			}
		}
	}
	// Positions are checked when used, but entries of other tracks are no use.
	kept := m.cues[:0]
	for _, c := range m.cues {
		if c.cluster >= m.first && c.cluster < m.end {
			kept = append(kept, c)
		}
	}
	m.cues = kept
	sort.SliceStable(m.cues, func(i, j int) bool { return m.cues[i].time < m.cues[j].time })
	return m, nil
}

// audioTrack is an audio track of a movie, as the app lists it.
type audioTrack struct {
	Track    uint64 `json:"track"`
	Language string `json:"language"`
	Name     string `json:"name,omitempty"`
	Codec    string `json:"codec,omitempty"`
}

// playing tells which audio track the player takes: the first one, unless
// another is asked for and the movie has it.
func (m *movie) playing(audio uint64) uint64 {
	for _, a := range m.audio {
		if a.Track == audio {
			return audio
		}
	}
	if len(m.audio) > 0 {
		return m.audio[0].Track
	}
	return 0
}

// tracksFor gives the Tracks element with the chosen audio track first among
// the audio tracks. The player on Vega plays the first one and offers no choice.
func (m *movie) tracksFor(audio uint64) []byte {
	if len(m.audio) < 2 || m.playing(audio) != audio || m.audio[0].Track == audio {
		return m.tracks
	}
	_, _, head, _ := element(m.tracks)
	body := m.tracks[head:]
	type child struct {
		raw   []byte
		audio uint64 // the track number of an audio track
	}
	var all []child
	children(body, func(id uint32, at int, inner []byte) {
		_, _, h, _ := element(body[at:])
		raw := bytes.Clone(body[at : at+h+len(inner)])
		c := child{raw: raw}
		switch id {
		case idCRC32:
			raw[0] = idVoid // the checksum no longer holds
		case idTrackEntry:
			var n, kind uint64
			children(raw[h:], func(id uint32, _ int, b []byte) {
				switch id {
				case idTrackNumber:
					n = number(b)
				case idTrackType:
					kind = number(b)
				}
			})
			if kind == 2 {
				c.audio = n
			}
			children(raw[h:], func(id uint32, at int, b []byte) {
				switch {
				case id == idCRC32:
					raw[h+at] = idVoid
				case id == idFlagDefault && kind == 2 && len(b) == 1:
					b[0] = 0
					if n == audio {
						b[0] = 1
					}
				}
			})
		}
		all = append(all, c)
	})
	var order []child // the audio tracks in their new order
	for _, c := range all {
		if c.audio == audio {
			order = append(order, c)
		}
	}
	for _, c := range all {
		if c.audio != 0 && c.audio != audio {
			order = append(order, c)
		}
	}
	out := bytes.Clone(m.tracks[:head])
	for _, c := range all {
		if c.audio != 0 {
			c, order = order[0], order[1:]
		}
		out = append(out, c.raw...)
	}
	if len(out) != len(m.tracks) {
		return m.tracks
	}
	return out
}

// lookup finds where a SeekHead says that an element is, or -1.
func lookup(b []byte, want uint64) int64 {
	found := int64(-1)
	children(b, func(id uint32, _ int, entry []byte) {
		if id != idSeek {
			return
		}
		var name, at uint64
		children(entry, func(id uint32, _ int, body []byte) {
			switch id {
			case idSeekID:
				name = number(body)
			case idSeekPosition:
				at = number(body)
			}
		})
		if name == want && found < 0 {
			found = int64(at)
		}
	})
	return found
}

func raw2cues(b []byte, m *movie) (cues []cue) {
	video := m.video
	if video == 0 && m.tracks != nil {
		_, _, head, _ := element(m.tracks)
		children(m.tracks[head:], func(id uint32, _ int, track []byte) {
			var n, kind uint64
			children(track, func(id uint32, _ int, body []byte) {
				switch id {
				case idTrackNumber:
					n = number(body)
				case idTrackType:
					kind = number(body)
				}
			})
			if kind == 1 && video == 0 {
				video = n
			}
		})
	}
	children(b, func(id uint32, _ int, point []byte) {
		if id != idCuePoint {
			return
		}
		var at uint64
		children(point, func(id uint32, _ int, body []byte) {
			switch id {
			case idCueTime:
				at = number(body)
			case idCueTrackPositions:
				c := cue{inner: -1}
				var track uint64
				children(body, func(id uint32, _ int, body []byte) {
					switch id {
					case idCueTrack:
						track = number(body)
					case idCueClusterPosition:
						c.cluster = m.data + int64(number(body))
					case idCueRelativePosition:
						c.inner = int64(number(body))
					}
				})
				if track == video {
					c.time = at
					cues = append(cues, c)
				}
			}
		})
	})
	return
}

type cluster struct {
	body  int64 // where its elements begin
	end   int64 // -1 when the file leaves it open
	time  uint64
	stamp []byte // the timestamp element as it is in the file
}

func (m *movie) cluster(w *window, pos int64) (c cluster, err error) {
	b, err := w.peek(pos, 64)
	if err != nil {
		return c, err
	}
	id, size, head, ok := element(b)
	if !ok || id != idCluster {
		return c, errDamaged
	}
	c.body, c.end = pos+int64(head), -1
	if size >= 0 {
		c.end = c.body + size
	}
	// A checksum may come first.
	for at := head; at < len(b); {
		id, size, head, ok := element(b[at:])
		if !ok || size < 0 || at+head+int(size) > len(b) {
			break
		}
		if id == idTimestamp {
			c.stamp = bytes.Clone(b[at : at+head+int(size)])
			c.time = number(c.stamp[head:])
			return c, nil
		}
		at += head + int(size)
	}
	return c, errDamaged
}

// block tells the track, time and kind of a SimpleBlock or BlockGroup.
func (m *movie) block(w *window, pos int64, id uint32, size int64, head int) (track uint64, ticks int16, key bool, err error) {
	at := pos + int64(head)
	if id == idBlockGroup {
		key = true
		found := false
		for end := at + size; at < end; {
			b, err := w.peek(at, 12)
			if err != nil {
				return 0, 0, false, err
			}
			id, size, head, ok := element(b)
			if !ok || size < 0 {
				return 0, 0, false, errDamaged
			}
			switch id {
			case idBlock:
				if track, ticks, _, err = m.block(w, at, idSimpleBlock, size, head); err != nil {
					return 0, 0, false, err
				}
				found = true
			case idReferenceBlock:
				key = false
			}
			at += int64(head) + size
		}
		if !found {
			err = errDamaged
		}
		return
	}
	b, err := w.peek(at, 12)
	if err != nil {
		return 0, 0, false, err
	}
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false, errDamaged
	}
	n, mask := 1, byte(0x80)
	for b[0]&mask == 0 {
		n++
		mask >>= 1
	}
	if len(b) < n+3 {
		return 0, 0, false, errDamaged
	}
	track = uint64(b[0] &^ mask)
	for _, c := range b[1:n] {
		track = track<<8 | uint64(c)
	}
	return track, int16(binary.BigEndian.Uint16(b[n:])), b[n+2]&0x80 != 0, nil
}

// pick chooses a starting point by time. Without from it is the last one up to
// the target. With it, the nearest one that does go in the asked direction.
func pick(times []float64, target, from float64) int {
	after := sort.Search(len(times), func(i int) bool { return times[i] > target })
	i := max(0, after-1)
	if from < 0 {
		return i
	}
	if after < len(times) && times[after]-target < target-times[i] {
		i = after
	}
	for target > from && times[i] <= from+0.5 && i+1 < len(times) {
		i++
	}
	for target < from && times[i] >= from-0.5 && i > 0 {
		i--
	}
	return i
}

func (m *movie) seconds(ticks uint64) float64 {
	return (float64(ticks) - float64(m.start)) * m.scale
}

// search finds the last cluster up to the target in a file without an index.
func (m *movie) search(ctx context.Context, target float64) (cue, error) {
	best := cue{time: m.start, cluster: m.first, inner: -1}
	w := &window{ctx: ctx, src: m.src, step: 512 << 10}
	low, high := m.first, m.end
	for high-low > 1<<20 {
		middle := low + (high-low)/2
		at, c, err := m.next(w, middle, high)
		if err != nil && err != errNoKeyFrame {
			return best, err
		}
		if err == errNoKeyFrame || m.seconds(c.time) > target {
			high = middle
			continue
		}
		best = cue{time: c.time, cluster: at, inner: -1}
		low = at
	}
	// What is left is short enough to walk through.
	w.step = 1 << 20
	for {
		at, c, err := m.next(w, best.cluster+4, high)
		if err == errNoKeyFrame || (err == nil && m.seconds(c.time) > target) {
			return best, nil
		}
		if err != nil {
			return best, err
		}
		best = cue{time: c.time, cluster: at, inner: -1}
	}
}

// next finds the first cluster at or after pos by its signature.
func (m *movie) next(w *window, pos, end int64) (int64, cluster, error) {
	mark := []byte{0x1F, 0x43, 0xB6, 0x75}
	for limit := pos + 32<<20; pos < min(end, limit); {
		b, err := w.peek(pos, 512<<10)
		if err != nil && err != io.EOF {
			return 0, cluster{}, err
		}
		if len(b) < len(mark) {
			break
		}
		i := bytes.Index(b, mark)
		if i < 0 {
			pos += int64(len(b) - len(mark) + 1)
			continue
		}
		if c, err := m.cluster(w, pos+int64(i)); err == nil {
			return pos + int64(i), c, nil
		}
		pos += int64(i + 1)
	}
	return 0, cluster{}, errNoKeyFrame
}

// part is the movie from one point on: new headers, then untouched data.
type part struct {
	src   *remote
	front []byte
	from  int64
	end   int64
	start float64
}

func (m *movie) part(ctx context.Context, at cue, audio uint64) (*part, error) {
	w := &window{ctx: ctx, src: m.src, step: 64 << 10}
	pos := at.cluster
	inner := at.inner
	for steps, limit := 0, pos+64<<20; pos < min(m.end, limit) && steps < 4000; {
		c, err := m.cluster(w, pos)
		if err != nil {
			return nil, err
		}
		try := func(pos int64) (next int64, found *part, err error) {
			b, err := w.peek(pos, 12)
			if err != nil {
				return 0, nil, err
			}
			id, size, head, ok := element(b)
			if ok && (id == idCluster || id == idCues) {
				return pos, nil, nil // the end of a cluster without a size
			}
			if !ok || size < 0 {
				return 0, nil, errDamaged
			}
			next = pos + int64(head) + size
			if id != idSimpleBlock && id != idBlockGroup {
				return next, nil, nil
			}
			track, ticks, key, err := m.block(w, pos, id, size, head)
			if err != nil || track != m.video || !key {
				return next, nil, err
			}
			time := uint64(max(0, int64(c.time)+int64(ticks)))
			return next, m.compose(c, pos, time, audio), nil
		}
		if inner >= 0 {
			if _, found, err := try(c.body + inner); err == nil && found != nil {
				return found, nil
			}
			inner = -1
		}
		next := c.body
		for next < m.end && (c.end < 0 || next < c.end) {
			steps++
			after, found, err := try(next)
			if err != nil || found != nil {
				return found, err
			}
			if after == next {
				break
			}
			next = after
		}
		pos = next
		// Other elements may stand between clusters.
		for pos < m.end {
			b, err := w.peek(pos, 12)
			if err != nil {
				return nil, errNoKeyFrame
			}
			id, size, head, ok := element(b)
			if !ok {
				return nil, errDamaged
			}
			if id == idCluster {
				break
			}
			if size < 0 {
				return nil, errDamaged
			}
			pos += int64(head) + size
		}
	}
	return nil, errNoKeyFrame
}

func sized(id uint32, size int64) []byte {
	b := binary.BigEndian.AppendUint32(nil, id)
	if size < 0 {
		return append(b, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF)
	}
	return binary.BigEndian.AppendUint64(b, 1<<56|uint64(size))
}

func (m *movie) compose(c cluster, from int64, ticks uint64, audio uint64) *part {
	start := m.seconds(ticks)
	info := bytes.Clone(m.info)
	_, _, head, _ := element(info)
	children(info[head:], func(id uint32, at int, body []byte) {
		switch id {
		case idDuration:
			// The player counts from zero again, so tell it what is left.
			left := max(1, m.duration-(float64(ticks)-float64(m.start)))
			if len(body) == 4 {
				binary.BigEndian.PutUint32(body, math.Float32bits(float32(left)))
			} else if len(body) == 8 {
				binary.BigEndian.PutUint64(body, math.Float64bits(left))
			}
		case idCRC32:
			info[head+at] = idVoid
		}
	})
	front := bytes.Clone(m.ebml)
	front = append(front, sized(idSegment, -1)...)
	front = append(front, info...)
	front = append(front, m.tracksFor(audio)...)
	size := int64(-1)
	if c.end >= 0 {
		size = int64(len(c.stamp)) + c.end - from
	}
	front = append(front, sized(idCluster, size)...)
	front = append(front, c.stamp...)
	return &part{src: m.src, front: front, from: from, end: m.end, start: start}
}

// tape reads a part, and reconnects when the source drops the connection.
type tape struct {
	ctx    context.Context
	part   *part
	pos    int64
	body   io.ReadCloser
	cancel context.CancelFunc
}

func (t *tape) size() int64 { return int64(len(t.part.front)) + t.part.end - t.part.from }

func (t *tape) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		offset += t.pos
	case io.SeekEnd:
		offset += t.size()
	}
	if offset < 0 {
		return 0, errors.New("negative position")
	}
	if offset != t.pos {
		t.Close()
	}
	t.pos = offset
	return offset, nil
}

func (t *tape) Close() error {
	if t.body != nil {
		t.cancel()
		t.body.Close()
		t.body = nil
	}
	return nil
}

func (t *tape) Read(b []byte) (int, error) {
	if t.pos >= t.size() {
		return 0, io.EOF
	}
	if front := t.part.front; t.pos < int64(len(front)) {
		n := copy(b, front[t.pos:])
		t.pos += int64(n)
		return n, nil
	}
	for try := 0; ; try++ {
		n, err := t.attempt(b)
		if n > 0 {
			t.pos += int64(n)
			return n, nil
		}
		t.Close()
		if try == 6 {
			return 0, err
		}
		select {
		case <-t.ctx.Done():
			return 0, t.ctx.Err()
		case <-time.After(200 * time.Millisecond << try):
		}
	}
}

func (t *tape) attempt(b []byte) (int, error) {
	if t.body == nil {
		ctx, cancel := context.WithCancel(t.ctx)
		at := t.part.from + t.pos - int64(len(t.part.front))
		body, err := t.part.src.open(ctx, at, t.part.end)
		if err != nil {
			cancel()
			return 0, err
		}
		t.body, t.cancel = body, cancel
	}
	// Only counts while waiting for data, not while the player is paused.
	stalled := time.AfterFunc(20*time.Second, t.cancel)
	defer stalled.Stop()
	n, err := t.body.Read(b)
	if n == 0 && err == nil {
		err = io.ErrNoProgress
	}
	return n, err
}

var restarts struct {
	mu     sync.Mutex
	server *http.Server
	base   string
	movie  *movie
	parts  map[string]*part
	order  []string
	stops  int
}

func stopRestarts() {
	restarts.mu.Lock()
	defer restarts.mu.Unlock()
	if restarts.server != nil {
		restarts.server.Close()
	}
	restarts.server, restarts.movie, restarts.parts, restarts.order = nil, nil, nil, nil
	restarts.stops++
}

func serveRestart(w http.ResponseWriter, r *http.Request) {
	restarts.mu.Lock()
	p := restarts.parts[r.URL.Path]
	restarts.mu.Unlock()
	if p == nil || (r.Method != "GET" && r.Method != "HEAD") {
		http.NotFound(w, r)
		return
	}
	t := &tape{ctx: r.Context(), part: p}
	defer t.Close()
	w.Header().Set("Content-Type", "video/x-matroska")
	http.ServeContent(w, r, "", time.Time{}, t)
}

type restart struct {
	URL    string       `json:"url"`
	Start  float64      `json:"start"`
	Audio  []audioTrack `json:"audio,omitempty"`
	Chosen uint64       `json:"chosen,omitempty"` // the audio track it plays
}

// choices reads what the app adds to an address for the engine: the address
// itself still goes to the source unchanged.
func choices(address string) (base string, audio uint64, list bool) {
	if base, ok := strings.CutSuffix(address, "#stremio-tracks"); ok {
		return base, 0, true
	}
	if at := strings.LastIndex(address, "#stremio-audio="); at >= 0 {
		if n, err := strconv.ParseUint(address[at+len("#stremio-audio="):], 10, 64); err == nil {
			return address[:at], n, false
		}
	}
	return address, 0, false
}

// audioTracks lists the audio tracks of a Matroska source.
func audioTracks(ctx context.Context, address string) (*restart, error) {
	if !strings.HasPrefix(address, "http://") && !strings.HasPrefix(address, "https://") {
		return nil, errors.New("only web addresses can be opened")
	}
	restarts.mu.Lock()
	m, stops := restarts.movie, restarts.stops
	restarts.mu.Unlock()
	if m == nil || m.src.address != address {
		var err error
		if m, err = load(ctx, address); err != nil {
			return nil, err
		}
		restarts.mu.Lock()
		if restarts.stops == stops {
			restarts.movie = m
		}
		restarts.mu.Unlock()
	}
	return &restart{Audio: m.audio, Chosen: m.playing(0)}, nil
}

// restartAt offers the movie from the target on, in seconds. A from below zero
// asks for the last point up to the target, as when resuming.
func restartAt(ctx context.Context, address string, target, from float64) (*restart, error) {
	return restartWith(ctx, address, target, from, 0)
}

// restartWith also puts the chosen audio track first, by its track number.
func restartWith(ctx context.Context, address string, target, from float64, audio uint64) (*restart, error) {
	if !strings.HasPrefix(address, "http://") && !strings.HasPrefix(address, "https://") {
		return nil, errors.New("only web addresses can be opened")
	}
	if math.IsNaN(target) || math.IsInf(target, 0) || math.IsNaN(from) || math.IsInf(from, 0) {
		return nil, errNoKeyFrame
	}
	restarts.mu.Lock()
	m, stops := restarts.movie, restarts.stops
	restarts.mu.Unlock()
	if m == nil || m.src.address != address {
		var err error
		if m, err = load(ctx, address); err != nil {
			return nil, err
		}
	}
	var p *part
	var err error
	if len(m.cues) > 0 {
		times := make([]float64, len(m.cues))
		for i, c := range m.cues {
			times[i] = m.seconds(c.time)
		}
		p, err = m.part(ctx, m.cues[pick(times, target, from)], audio)
	}
	if length := m.duration * m.scale; length > 0 {
		target = min(target, length)
	}
	// Without an index a key frame can be missing near the end, or come so late
	// that a skip back would go forward: then look earlier.
	for _, back := range []float64{0, 1, 2, 5, 10, 20, 60} {
		if p != nil || ctx.Err() != nil {
			break
		}
		var at cue
		if at, err = m.search(ctx, target-back); err == nil {
			p, err = m.part(ctx, at, audio)
		}
		if p != nil && target < from && p.start >= from-0.5 && at.cluster > m.first && back < 60 {
			p = nil
		}
	}
	if p == nil && err == nil {
		err = errNoKeyFrame
	}
	if err != nil {
		return nil, err
	}
	name := make([]byte, 16)
	if _, err := rand.Read(name); err != nil {
		return nil, err
	}
	path := "/" + hex.EncodeToString(name)
	restarts.mu.Lock()
	defer restarts.mu.Unlock()
	if restarts.stops != stops {
		return nil, errors.New("playback was stopped")
	}
	if restarts.server == nil {
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		restarts.server = &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(serveRestart)}
		restarts.base = "http://" + listener.Addr().String()
		restarts.parts = map[string]*part{}
		go restarts.server.Serve(listener)
	}
	restarts.movie = m
	restarts.parts[path] = p
	// The previous one can still be playing until the player switches over.
	if restarts.order = append(restarts.order, path); len(restarts.order) > 3 {
		delete(restarts.parts, restarts.order[0])
		restarts.order = restarts.order[1:]
	}
	return &restart{restarts.base + path, p.start, m.audio, m.playing(audio)}, nil
}
