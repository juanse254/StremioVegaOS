package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type layout struct {
	cues     string // "front", "end", "none"
	inner    bool   // the index tells the block inside the cluster
	openEnd  bool   // sizes of segment and clusters are left open
	groups   bool   // BlockGroups instead of SimpleBlocks
	checksum bool
	offset   uint64 // time of the first frame
	double   bool   // 8-byte duration
	audio    bool   // more audio tracks, which have no frames
}

func el(id uint32, body []byte) []byte {
	var b []byte
	for shift := 24; shift >= 0; shift -= 8 {
		if c := byte(id >> shift); len(b) > 0 || c != 0 {
			b = append(b, c)
		}
	}
	b = binary.BigEndian.AppendUint64(b, 1<<56|uint64(len(body)))
	return append(b, body...)
}

func num(id uint32, n uint64) []byte { return el(id, binary.BigEndian.AppendUint64(nil, n)) }

type frame struct {
	track uint64
	time  uint64
	key   bool
	data  string
}

const step = 40 // milliseconds between frames

// film makes a file of 1000 clusters of one second with a key frame every 2 s.
func film(l layout) (file []byte, frames []frame) {
	ebml := el(idEBML, el(0x4282, []byte("matroska")))
	info := num(idTimestampScale, 1000000)
	if l.double {
		info = append(info, el(idDuration, binary.BigEndian.AppendUint64(nil, math.Float64bits(1000000)))...)
	} else {
		info = append(info, el(idDuration, binary.BigEndian.AppendUint32(nil, math.Float32bits(1000000)))...)
	}
	if l.checksum {
		info = append(el(idCRC32, []byte{1, 2, 3, 4}), info...)
	}
	head := el(idInfo, info)
	tracks := append(
		el(idTrackEntry, append(num(idTrackNumber, 1), num(idTrackType, 2)...)),
		el(idTrackEntry, append(num(idTrackNumber, 2), num(idTrackType, 1)...))...)
	if l.audio {
		entry := func(parts ...[]byte) []byte { return el(idTrackEntry, bytes.Join(parts, nil)) }
		tracks = bytes.Join([][]byte{
			entry(num(idTrackNumber, 1), num(idTrackType, 2), el(idCodecID, []byte("A_EAC3")), el(idLanguage, []byte("eng\x00")), el(idFlagDefault, []byte{1})),
			el(idCRC32, []byte{1, 2, 3, 4}),
			entry(num(idTrackNumber, 2), num(idTrackType, 1)),
			entry(num(idTrackNumber, 3), num(idTrackType, 2), el(idLanguage, []byte("spa")), el(idName, []byte("Latino")), el(idFlagDefault, []byte{0})),
			entry(num(idTrackNumber, 4), num(idTrackType, 2), el(idLanguage, []byte("fre")), el(idLanguageBCP47, []byte("fr-CA"))),
			entry(num(idTrackNumber, 5), num(idTrackType, 2)),
		}, nil)
	}
	head = append(head, el(idTracks, tracks)...)
	var clusters []byte
	var at []int // of each cluster
	var inner []int
	var keys []uint64
	for c := 0; c < 1000; c++ {
		base := l.offset + uint64(c)*1000
		body := num(idTimestamp, base)
		if l.checksum {
			body = append(el(idCRC32, []byte{1, 2, 3, 4}), body...)
		}
		for f := 0; f < 1000/step; f++ {
			for track := uint64(1); track <= 2; track++ {
				key := track == 1 || (c%2 == 0 && f == 3)
				fr := frame{track, base + uint64(f*step), key, fmt.Sprintf("%d/%d/%d%s", track, c, f, strings.Repeat("x", 40))}
				if track == 2 && key {
					at = append(at, len(clusters))
					inner = append(inner, len(body))
					keys = append(keys, fr.time)
				}
				block := binary.BigEndian.AppendUint16([]byte{0x80 | byte(track)}, uint16(f*step))
				if l.groups {
					block = append(append(block, 0), fr.data...)
					group := el(idBlock, block)
					if !key {
						group = append(group, num(idReferenceBlock, 1)...)
					}
					body = append(body, el(idBlockGroup, group)...)
				} else {
					flag := byte(0)
					if key {
						flag = 0x80
					}
					body = append(body, el(idSimpleBlock, append(append(block, flag), fr.data...))...)
				}
				frames = append(frames, fr)
			}
		}
		if l.openEnd {
			clusters = append(append(clusters, sized(idCluster, -1)...), body...)
		} else {
			clusters = append(append(clusters, sized(idCluster, int64(len(body)))...), body...)
		}
	}
	index := func(first int) []byte {
		var b []byte
		for i, t := range keys {
			where := append(num(idCueTrack, 2), num(idCueClusterPosition, uint64(first+at[i]))...)
			if l.inner {
				where = append(where, num(idCueRelativePosition, uint64(inner[i]))...)
			}
			b = append(b, el(idCuePoint, append(num(idCueTime, t), el(idCueTrackPositions, where)...))...)
		}
		return el(idCues, b)
	}
	seek := func(to int) []byte {
		return el(idSeekHead, el(idSeek, append(el(idSeekID, []byte{0x1C, 0x53, 0xBB, 0x6B}), num(idSeekPosition, uint64(to))...)))
	}
	var body []byte
	switch l.cues {
	case "front":
		size := len(head) + len(index(0))
		body = append(append(body, head...), index(size)...)
		body = append(body, clusters...)
	case "end":
		first := len(seek(0)) + len(head)
		body = append(append(append(body, seek(first+len(clusters))...), head...), clusters...)
		body = append(body, index(first)...)
	default:
		body = append(append(body, head...), clusters...)
	}
	size := int64(len(body))
	if l.openEnd {
		size = -1
	}
	return append(append(ebml, sized(idSegment, size)...), body...), frames
}

// demux reads a file front to back, as the player does. It knows nothing of
// the code under test except how element headers look.
func demux(t *testing.T, b []byte) (duration float64, frames []frame) {
	t.Helper()
	var base uint64
	block := func(body []byte, key bool) {
		frames = append(frames, frame{uint64(body[0] &^ 0x80), base + uint64(binary.BigEndian.Uint16(body[1:])), key, string(body[4:])})
	}
	for pos := 0; pos < len(b); {
		id, size, head, ok := element(b[pos:])
		if !ok {
			t.Fatalf("broken element at %d of %d", pos, len(b))
		}
		pos += head
		if id == idSegment || id == idCluster || id == idInfo {
			continue
		}
		if size < 0 || pos+int(size) > len(b) {
			t.Fatalf("element %X at %d runs past the end", id, pos)
		}
		body := b[pos : pos+int(size)]
		switch id {
		case idDuration:
			duration = float(body)
		case idTimestamp:
			base = number(body)
		case idSimpleBlock:
			block(body, body[3]&0x80 != 0)
		case idBlockGroup:
			key := true
			var inside []byte
			children(body, func(id uint32, _ int, body []byte) {
				if id == idBlock {
					inside = body
				}
				key = key && id != idReferenceBlock
			})
			block(inside, key)
		case idEBML, idTracks, idCues, idTimestampScale, idCRC32, idVoid, idSeekHead:
		default:
			t.Fatalf("unexpected element %X at %d", id, pos)
		}
		pos += int(size)
	}
	return
}

type source struct {
	file     []byte
	requests atomic.Int32
	bytes    atomic.Int64
	cut      int64 // drop each connection after this many bytes
	ranges   bool
}

func (s *source) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.requests.Add(1)
	if !s.ranges {
		w.Write(s.file)
		return
	}
	http.ServeContent(&counter{w, s, 0}, r, "", time.Time{}, bytes.NewReader(s.file))
}

type counter struct {
	http.ResponseWriter
	s *source
	n int64
}

func (c *counter) Write(b []byte) (int, error) {
	if c.s.cut > 0 && c.n+int64(len(b)) > c.s.cut {
		c.ResponseWriter.Write(b[:max(0, c.s.cut-c.n)])
		panic(http.ErrAbortHandler)
	}
	n, err := c.ResponseWriter.Write(b)
	c.n += int64(n)
	c.s.bytes.Add(int64(n))
	return n, err
}

func serve(t *testing.T, s *source) string {
	server := httptest.NewServer(s)
	t.Cleanup(func() { stopRestarts(); server.Close() })
	return server.URL + "/film.mkv"
}

func get(t *testing.T, url, span string) ([]byte, *http.Response) {
	t.Helper()
	req, _ := http.NewRequest("GET", url, nil)
	if span != "" {
		req.Header.Set("Range", span)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return b, resp
}

func same(t *testing.T, got, want []frame) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%d frames, want %d", len(got), len(want))
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("frame %d is %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestRestartLayouts(t *testing.T) {
	for _, l := range []layout{
		{cues: "front"}, {cues: "front", inner: true}, {cues: "end"}, {cues: "end", inner: true, double: true},
		{cues: "end", groups: true, checksum: true}, {cues: "end", openEnd: true}, {cues: "none"},
		{cues: "none", openEnd: true, groups: true}, {cues: "end", offset: 5000}, {cues: "none", offset: 5000},
	} {
		t.Run(fmt.Sprintf("%+v", l), func(t *testing.T) {
			file, frames := film(l)
			s := &source{file: file, ranges: true}
			address := serve(t, s)
			for _, target := range []float64{0, 1, 301.5, 612.12, 998.9, 5000} {
				got, err := restartAt(context.Background(), address, target, -1)
				if err != nil {
					t.Fatalf("to %v: %v", target, err)
				}
				// Key frames are at 0.12, 2.12, 4.12… after the first frame.
				want := min(998.12, math.Floor(max(0, target-0.12)/2)*2+0.12)
				if math.Abs(got.Start-want) > 0.001 {
					// Without an index a later cluster can be found by chance only.
					if l.cues != "none" || got.Start > target+2.2 || got.Start < target-4 && target < 1000 {
						t.Fatalf("to %v: starts at %v, want %v", target, got.Start, want)
					}
				}
				b, _ := get(t, got.URL, "")
				duration, seen := demux(t, b)
				if d := duration/1000 + got.Start; math.Abs(d-1000) > 0.1 {
					t.Errorf("to %v: the whole length became %v", target, d)
				}
				from := 0
				for frames[from].track != 2 || !frames[from].key || math.Abs(float64(frames[from].time-l.offset)/1000-got.Start) > 0.0005 {
					from++
				}
				same(t, seen, frames[from:])
				if !seen[0].key || seen[0].track != 2 {
					t.Fatal("does not start with a key frame of the video")
				}
				part, resp := get(t, got.URL, "bytes=1000-200999")
				if resp.StatusCode != 206 || !bytes.Equal(part, b[1000:min(len(b), 201000)]) {
					t.Fatalf("to %v: a part differs, status %d", target, resp.StatusCode)
				}
			}
		})
	}
}

func TestRestartDirection(t *testing.T) {
	times := []float64{0, 10, 20, 30, 40}
	for _, c := range []struct {
		target, from float64
		want         int
	}{
		{25, -1, 2}, {9, -1, 0}, {100, -1, 4}, {0, -1, 0},
		{27, 12, 3}, {22, 12, 2}, {22, 21, 3}, {31, 30, 4}, {45, 41, 4},
		{18, 28, 2}, {12, 18, 1}, {19, 20.2, 1}, {0, 5, 0}, {2, 10.2, 0},
	} {
		if got := pick(times, c.target, c.from); got != c.want {
			t.Errorf("from %v to %v picked %v", c.from, c.target, times[got])
		}
	}
}

func TestRestartSurvivesDrops(t *testing.T) {
	file, frames := film(layout{cues: "end"})
	s := &source{file: file, ranges: true}
	got, err := restartAt(context.Background(), serve(t, s), 500, -1)
	if err != nil {
		t.Fatal(err)
	}
	s.cut = 1 << 20
	b, _ := get(t, got.URL, "")
	_, seen := demux(t, b)
	same(t, seen, frames[len(frames)-len(seen):])
	if len(seen) < 24000 {
		t.Fatalf("only %d frames", len(seen))
	}
}

func TestRestartGoesTheRightWay(t *testing.T) {
	for _, cues := range []string{"end", "none"} {
		file, _ := film(layout{cues: cues})
		address := serve(t, &source{file: file, ranges: true})
		for _, from := range []float64{30.4, 301, 702.7, 996} {
			for _, by := range []float64{-30, -10, -5, -2.5, 2.5, 5, 10, 30} {
				target := min(999.9, max(0, from+by))
				got, err := restartAt(context.Background(), address, target, from)
				if err != nil {
					t.Fatal(err)
				}
				last := target > 998
				if (by < 0) != (got.Start < from) || (math.Abs(got.Start-target) > 4 && !last) {
					t.Errorf("index %s: from %v to %v went to %v", cues, from, target, got.Start)
				}
			}
		}
		stopRestarts()
	}
}

func TestRestartStopped(t *testing.T) {
	file, _ := film(layout{cues: "end"})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(file))
	}))
	defer slow.Close()
	time.AfterFunc(20*time.Millisecond, stopRestarts)
	if _, err := restartAt(context.Background(), slow.URL, 300, -1); err == nil || restarts.server != nil {
		t.Errorf("kept going after the stop: %v", err)
	}
}

func TestRestartReadsLittle(t *testing.T) {
	file, _ := film(layout{cues: "end"})
	s := &source{file: file, ranges: true}
	address := serve(t, s)
	for i := 0; i < 5; i++ {
		if _, err := restartAt(context.Background(), address, float64(100*i), -1); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("%d requests, %d of %d bytes", s.requests.Load(), s.bytes.Load(), len(file))
	if s.requests.Load() > 8 {
		t.Errorf("%d requests", s.requests.Load())
	}
}

func TestRestartRefusals(t *testing.T) {
	file, _ := film(layout{cues: "end"})
	for name, s := range map[string]*source{
		"not a Matroska file": {file: append([]byte("\x00\x00\x00\x18ftypmp42"), make([]byte, 5000)...), ranges: true},
		"from the middle":     {file: file},
		"could not be read":   {file: file[:60], ranges: true},
		"answered 404":        nil,
	} {
		address := ""
		if s != nil {
			address = serve(t, s)
		} else {
			missing := httptest.NewServer(http.NotFoundHandler())
			defer missing.Close()
			address = missing.URL + "/private-key"
		}
		_, err := restartAt(context.Background(), address, 300, -1)
		if err == nil || !strings.Contains(err.Error(), name) || strings.Contains(err.Error(), "private") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := restartAt(context.Background(), "file:///etc/passwd", 3, -1); err == nil {
		t.Error("a local file was accepted")
	}
}

func TestRestartDamagedFiles(t *testing.T) {
	file, _ := film(layout{cues: "end", inner: true})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	seed := uint32(1)
	for round := 0; round < 150 && ctx.Err() == nil; round++ {
		broken := bytes.Clone(file)
		for i := 0; i < 40; i++ {
			seed = seed*1664525 + 1013904223
			at := int(seed) % 3000
			if at < 0 {
				at = -at
			}
			if i%2 == 1 {
				at = len(broken) - 1 - at*10
			}
			broken[at] ^= byte(seed >> 9)
		}
		server := httptest.NewServer(&source{file: broken, ranges: true})
		short, stop := context.WithTimeout(ctx, 2*time.Second)
		restartAt(short, server.URL, 500, -1) // must neither crash nor hang
		stop()
		stopRestarts()
		server.Close()
	}
}

// walk checks that a real file is whole: every element ends where the next one
// begins, the times go on, and the first thing to show is a video key frame.
func walk(t *testing.T, b []byte) {
	t.Helper()
	clusters, blocks, last := 0, 0, uint64(0)
	for pos := 0; pos < len(b); {
		id, size, head, ok := element(b[pos:])
		if !ok {
			t.Fatalf("broken element at %d of %d", pos, len(b))
		}
		pos += head
		if id == idSegment {
			continue
		}
		if size < 0 || pos+int(size) > len(b) {
			t.Fatalf("element %X at %d runs past the end", id, pos)
		}
		if id == idCluster {
			clusters++
			end := 0
			body := b[pos : pos+int(size)]
			children(body, func(id uint32, at int, inside []byte) {
				_, _, head, _ := element(body[at:])
				end = at + head + len(inside)
				switch id {
				case idTimestamp:
					if n := number(inside); n < last {
						t.Fatalf("the time goes back from %d to %d", last, n)
					} else {
						last = n
					}
				case idSimpleBlock:
					if blocks++; blocks == 1 && inside[3]&0x80 == 0 {
						t.Fatal("does not start with a key frame")
					}
				case idBlockGroup:
					blocks++
				}
			})
			if end != len(body) {
				t.Fatalf("cluster %d is broken at %d of %d", clusters, end, len(body))
			}
		}
		pos += int(size)
	}
	if clusters == 0 || blocks == 0 {
		t.Fatal("nothing to play")
	}
}

// Reads real files over the web: RESTART_URLS="address address".
func TestRestartRealFiles(t *testing.T) {
	urls := strings.Fields(os.Getenv("RESTART_URLS"))
	if len(urls) == 0 {
		t.Skip("no addresses given")
	}
	for _, address := range urls {
		t.Run(address[strings.LastIndex(address, "/")+1:], func(t *testing.T) {
			defer stopRestarts()
			began := time.Now()
			m, err := load(context.Background(), address)
			if err != nil {
				t.Fatal(err)
			}
			length := m.duration * m.scale
			whole, _ := get(t, address, "")
			t.Logf("%.1f s long, %d bytes, %d index entries, read in %v", length, m.src.size, len(m.cues), time.Since(began).Round(time.Millisecond))
			for _, share := range []float64{0.3, 0.7} {
				began = time.Now()
				got, err := restartAt(context.Background(), address, length*share, -1)
				if err != nil {
					t.Fatal(err)
				}
				took := time.Since(began).Round(time.Millisecond)
				b, resp := get(t, got.URL, "")
				walk(t, b)
				// Apart from the headers it must be the end of the same file.
				same := 0
				for same < len(b) && b[len(b)-1-same] == whole[len(whole)-1-same] {
					same++
				}
				if len(b)-same > 200<<10 || float64(same) < float64(len(whole))*(1-share)*0.5 {
					t.Errorf("only %d of %d bytes are those of the file", same, len(b))
				}
				t.Logf("to %.1f: starts at %.2f, ready in %v, status %d, %d bytes", length*share, got.Start, took, resp.StatusCode, len(b))
			}
		})
	}
}

// trackOrder reads the track numbers in the Tracks element of a file, and
// which tracks say that they are the default, and whether it has a checksum.
func trackOrder(t *testing.T, b []byte) (order []uint64, defaults []uint64, checksum bool) {
	t.Helper()
	for pos := 0; pos < len(b); {
		id, size, head, ok := element(b[pos:])
		if !ok {
			t.Fatalf("broken element at %d", pos)
		}
		pos += head
		if id == idSegment {
			continue
		}
		if id == idTracks {
			children(b[pos:pos+int(size)], func(id uint32, _ int, entry []byte) {
				checksum = checksum || id == idCRC32
				if id != idTrackEntry {
					return
				}
				var n uint64
				children(entry, func(id uint32, _ int, body []byte) {
					switch id {
					case idTrackNumber:
						n = number(body)
					case idFlagDefault:
						if number(body) == 1 {
							defaults = append(defaults, n)
						}
					}
				})
				order = append(order, n)
			})
			return
		}
		pos += int(size)
	}
	t.Fatal("no tracks")
	return
}

func TestRestartAudioChoice(t *testing.T) {
	file, frames := film(layout{cues: "front", audio: true})
	address := serve(t, &source{file: file, ranges: true})
	list, err := audioTracks(context.Background(), address)
	if err != nil {
		t.Fatal(err)
	}
	want := []audioTrack{{1, "eng", "", "A_EAC3"}, {3, "spa", "Latino", ""}, {4, "fr-CA", "", ""}, {5, "eng", "", ""}}
	if fmt.Sprint(list.Audio) != fmt.Sprint(want) || list.Chosen != 1 || list.URL != "" {
		t.Fatalf("listed %+v", list)
	}
	for _, c := range []struct {
		audio, chosen   uint64
		order, defaults string
	}{
		{0, 1, "[1 2 3 4 5]", "[1]"},
		{1, 1, "[1 2 3 4 5]", "[1]"},
		{3, 3, "[3 2 1 4 5]", "[3]"},
		{5, 5, "[5 2 1 3 4]", "[]"},
		{9, 1, "[1 2 3 4 5]", "[1]"},
	} {
		got, err := restartWith(context.Background(), address, 301.5, -1, c.audio)
		if err != nil {
			t.Fatalf("audio %d: %v", c.audio, err)
		}
		b, _ := get(t, got.URL, "")
		order, defaults, checksum := trackOrder(t, b)
		if got.Chosen != c.chosen || fmt.Sprint(order) != c.order || fmt.Sprint(defaults) != c.defaults || len(got.Audio) != 4 {
			t.Errorf("audio %d: plays %d, tracks %v, defaults %v", c.audio, got.Chosen, order, defaults)
		}
		// A checksum stays only on tracks left as they were.
		if checksum != (c.order == "[1 2 3 4 5]") {
			t.Errorf("audio %d: checksum %v", c.audio, checksum)
		}
		_, seen := demux(t, b)
		from := 0
		for frames[from].track != 2 || !frames[from].key || math.Abs(float64(frames[from].time)/1000-got.Start) > 0.0005 {
			from++
		}
		same(t, seen, frames[from:])
	}
}

func TestChoicesInTheAddress(t *testing.T) {
	for _, c := range []struct {
		address, base string
		audio         uint64
		list          bool
	}{
		{"http://127.0.0.1:5000/film.mkv#stremio-audio=3", "http://127.0.0.1:5000/film.mkv", 3, false},
		{"https://example.org/a.mkv?k=1#stremio-tracks", "https://example.org/a.mkv?k=1", 0, true},
		{"https://example.org/a.mkv#part", "https://example.org/a.mkv#part", 0, false},
		{"https://example.org/a.mkv#stremio-audio=x", "https://example.org/a.mkv#stremio-audio=x", 0, false},
	} {
		base, audio, list := choices(c.address)
		if base != c.base || audio != c.audio || list != c.list {
			t.Errorf("%s: %s %d %v", c.address, base, audio, list)
		}
	}
}
