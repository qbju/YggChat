// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 h6e and YggChat contributors

package main

import (
	"encoding/hex"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yggdrasil-network/yggdrasil-go/src/config"
)

// minor 12-06: between an identity reset / device move and the restart
// (0.3–0.7 s) a message from an old contact was acked and written into the
// new history.
func TestNoOldMessagesAfterIdentitySwitch(t *testing.T) {
	defer func(f func()) { restartAfterReset = f }(restartAfterReset)
	for _, kind := range []string{"reset", "move"} {
		t.Run(kind, func(t *testing.T) {
			restarted := make(chan bool, 1)
			restartAfterReset = func() { restarted <- true }
			a, pc := tAppPC(t, tMe)
			a.cfg = config.GenerateConfig()
			a.cfgPath = filepath.Join(t.TempDir(), "cfg.json")
			a.store.Contacts[tHost] = Contact{Addr: tHost}
			var err error
			if kind == "reset" {
				err = a.resetIdentity()
			} else {
				b, _ := json.Marshal(moveBundle{V: 1, Key: hex.EncodeToString(config.GenerateConfig().PrivateKey), Store: json.RawMessage(`{"nick":"moved"}`)})
				err = a.importBundle(b)
			}
			if err != nil {
				t.Fatal(err)
			}
			a.handlePacket(net.ParseIP(tHost), wpkt(t, wire{T: "msg", ID: "late1", Text: "to the old ID", TS: time.Now().Unix()}))
			if len(pc.sent(tHost, "ack")) != 0 {
				t.Fatal("message acked (the sender drops it)")
			}
			a.store.mu.Lock()
			for _, m := range a.store.Messages {
				if m.ID == "late1" {
					t.Error("message kept in memory")
				}
			}
			a.store.mu.Unlock()
			a.store.mu.Lock()
			a.store.save() // a later save (timer, shutdown) mustn't write anything either
			a.store.mu.Unlock()
			b, _ := os.ReadFile(a.store.path)
			jb, _ := os.ReadFile(a.store.journalPath())
			if strings.Contains(string(b)+string(jb), "late1") {
				t.Fatal("message written to the new history")
			}
			<-restarted
		})
	}
}
