package main

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// TestTargetAcceptsBrowserMDNSCandidate 验证非回环模式显式开启 mDNS QueryOnly：
// 能够正常受理浏览器发出的 .local 候选，同时本端继续输出真实 IP host 候选供同局域网直连。
func TestTargetAcceptsBrowserMDNSCandidate(t *testing.T) {
	browserPC, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer browserPC.Close()
	if _, err := browserPC.CreateDataChannel("bootstrap", nil); err != nil {
		t.Fatal(err)
	}
	offer, err := browserPC.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gather := webrtc.GatheringCompletePromise(browserPC)
	if err := browserPC.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gather:
	case <-time.After(3 * time.Second):
	}
	// 注入一条典型浏览器的 .local mDNS host 候选，确认 target 侧不会因 mDNS 被禁用或格式异常而报错。
	offerSDP := browserPC.LocalDescription().SDP
	if !strings.HasSuffix(offerSDP, "\r\n") {
		offerSDP += "\r\n"
	}
	offerSDP += "a=candidate:4242424242 1 udp 2122260223 11111111-2222-3333-4444-555555555555.local 54321 typ host generation 0\r\n"

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	h := &helper{ctx: ctx, cancel: cancel}
	defer func() {
		if h.pc != nil {
			_ = h.pc.Close()
		}
	}()
	if err := h.start(command{Role: "target", Port: 19999, SDP: offerSDP}); err != nil {
		t.Fatalf("target failed to accept browser offer with .local mDNS candidate: %v", err)
	}
	answerSDP := h.pc.LocalDescription().SDP
	hasHostIP := false
	for _, line := range strings.Split(answerSDP, "\r\n") {
		if !strings.HasPrefix(line, "a=candidate:") || !strings.Contains(line, " typ host") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 6 && net.ParseIP(fields[4]) != nil {
			hasHostIP = true
			break
		}
	}
	if !hasHostIP {
		t.Fatalf("expected target Answer SDP to include real IP host candidate for LAN direct, got:\n%s", answerSDP)
	}
}

// TestLoopbackHostToHostDirect 验证回环模式下显式禁用 mDNS 后，source <-> target 仍稳定直连选出 host/host 候选对。
func TestLoopbackHostToHostDirect(t *testing.T) {
	echoListener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoListener.Close()
	targetPort := echoListener.Addr().(*net.TCPAddr).Port

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	src := &helper{ctx: ctx, cancel: cancel}
	dst := &helper{ctx: ctx, cancel: cancel}
	defer func() {
		if src.listener != nil {
			_ = src.listener.Close()
		}
		if src.pc != nil {
			_ = src.pc.Close()
		}
		if dst.pc != nil {
			_ = dst.pc.Close()
		}
	}()

	if err := src.start(command{Role: "source", Loopback: true}); err != nil {
		t.Fatalf("source start failed: %v", err)
	}
	if err := dst.start(command{Role: "target", Loopback: true, Port: targetPort, SDP: src.pc.LocalDescription().SDP}); err != nil {
		t.Fatalf("target start failed: %v", err)
	}
	if err := src.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: dst.pc.LocalDescription().SDP}); err != nil {
		t.Fatalf("source set answer failed: %v", err)
	}

	deadline := time.Now().Add(6 * time.Second)
	var pair *webrtc.ICECandidatePair
	for time.Now().Before(deadline) {
		if src.pc.SCTP() != nil && src.pc.SCTP().Transport() != nil && src.pc.SCTP().Transport().ICETransport() != nil {
			selected, err := src.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
			if err == nil && selected != nil {
				pair = selected
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if pair == nil {
		t.Fatal("timed out waiting for host-to-host selected candidate pair")
	}
	if pair.Local.Typ != webrtc.ICECandidateTypeHost || pair.Remote.Typ != webrtc.ICECandidateTypeHost {
		t.Fatalf("expected host/host direct pair, got %s/%s", pair.Local.Typ, pair.Remote.Typ)
	}
}
