// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// The queue: a body calls io.QueuePublish(topic, message) and the message
// lands where the Node runtime consumer already listens. A job operation
// is run by the consumer loop in main.go, which uses QueueReceive,
// QueueRequeue and QueueDead below — the same three calls the Node
// runtime makes, in the same order.
package arcodio

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// queuePrefix is the namespace the Node queue runtime writes under.
const queuePrefix = "arcod:q:"

// ErrNoQueue says the service bound no queue: a wiring mistake, not a
// client error.
var ErrNoQueue = errors.New("arcodio: no queue is bound to this service")

var (
	queueOnce   sync.Once
	queueClient *KV
)

// queueBroker builds the broker client. compose writes QUEUE_REDIS_URL for
// a redis bound as queue; the kv address is the fallback, because one
// redis may carry both stores. All three carry URL credentials through
// NewKVURL, so a protected broker gets AUTH on each fresh socket.
func queueBroker() *KV {
	if url := os.Getenv("QUEUE_REDIS_URL"); url != "" {
		return NewKVURL(url)
	}
	// KV_DRIVER=memory: the queue falls back to the in-process store, as
	// the Python memory store does under arcod test.
	if os.Getenv("KV_DRIVER") == "memory" {
		return NewMemoryKV()
	}
	if address := os.Getenv("KV_URL"); address != "" {
		return NewKVURL(address)
	}
	host, port := os.Getenv("KV_HOST"), os.Getenv("KV_PORT")
	if host != "" && port != "" {
		return NewKV(host + ":" + port)
	}
	if url := os.Getenv("REDIS_URL"); url != "" {
		return NewKVURL(url)
	}
	return nil
}

// queueConnection opens the broker on first use, so a service boots even
// while the store is starting.
func queueConnection() *KV {
	queueOnce.Do(func() {
		queueClient = queueBroker()
	})
	return queueClient
}

// queueMessageID stamps a fresh v4 uuid on the envelope, the same string
// Node randomUUID() writes: a Go or Python job sees it as io.MessageID(),
// and cancelJob can find the message regardless of the publisher kit.
func queueMessageID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// QueuePublish appends a message to a topic. The envelope is the Node
// runtime one, so one broker serves both languages; Go sorts map keys,
// and JSON makes the order irrelevant. The bool is the Node receipt:
// true once the broker accepted the message.
func (io *IO) QueuePublish(topic string, message any) (bool, error) {
	client := queueConnection()
	if client == nil {
		return false, ErrNoQueue
	}
	text, err := json.Marshal(map[string]any{"payload": message, "attempts": 0, "id": queueMessageID()})
	if err != nil {
		return false, err
	}
	if _, err := client.call("RPUSH", queuePrefix+topic, string(text)); err != nil {
		return false, err
	}
	return true, nil
}

// queueLaterSeq keeps sorted-set members apart: a set holds a member once,
// so two identical payloads would collapse into one. The nonce is stripped
// when the member is promoted.
var queueLaterSeq int64

// QueueLater parks a message until its due moment. The wire is the Node
// runtime one (B25): the member waits in "arcod:q:<topic>:later" scored by
// the moment, and QueueReceive promotes what is due.
func (io *IO) QueueLater(topic string, message any, delay time.Duration) (bool, error) {
	client := queueConnection()
	if client == nil {
		return false, ErrNoQueue
	}
	if delay < 0 {
		return false, errors.New("arcodio: QueueLater needs a non-negative delay")
	}
	text, err := json.Marshal(map[string]any{"payload": message, "attempts": 0, "id": queueMessageID()})
	if err != nil {
		return false, err
	}
	now := time.Now()
	nonce := strconv.FormatInt(now.UnixNano(), 36) + "-" + strconv.FormatInt(atomic.AddInt64(&queueLaterSeq, 1), 36)
	due := strconv.FormatInt(now.Add(delay).UnixMilli(), 10)
	if _, err := client.call("ZADD", queuePrefix+topic+":later", due, nonce+" "+string(text)); err != nil {
		return false, err
	}
	return true, nil
}

// queuePromote moves the due members of a topic into its list. ZREM is the
// claim: two replicas polling one topic race here and only the one that
// removed the member pushes it, so a delayed message is delivered once.
func queuePromote(topic string) error {
	client := queueConnection()
	reply, err := client.call("ZRANGEBYSCORE", queuePrefix+topic+":later", "-inf", strconv.FormatInt(time.Now().UnixMilli(), 10), "LIMIT", "0", "100")
	if err != nil {
		return err
	}
	items, ok := reply.([]any)
	if !ok {
		return nil
	}
	for _, item := range items {
		member, ok := item.(string)
		if !ok {
			continue
		}
		claimed, err := client.call("ZREM", queuePrefix+topic+":later", member)
		if err != nil {
			return err
		}
		if count, ok := claimed.(int64); !ok || count <= 0 {
			continue
		}
		text := member
		if index := strings.Index(member, " "); index >= 0 {
			text = member[index+1:]
		}
		if _, err := client.call("RPUSH", queuePrefix+topic, text); err != nil {
			return err
		}
	}
	return nil
}

// QueueReceive takes the oldest message of a topic. The bool says the topic
// was not empty: an idle poll is not an error, and the caller sleeps
// instead of spinning. The Node runtime drains the same key with LPOP, so
// either side can consume the other side's messages.
func (io *IO) QueueReceive(topic string) (string, bool, error) {
	client := queueConnection()
	if client == nil {
		return "", false, ErrNoQueue
	}
	if err := queuePromote(topic); err != nil {
		return "", false, err
	}
	reply, err := client.call("LPOP", queuePrefix+topic)
	if err != nil {
		return "", false, err
	}
	text, ok := reply.(string)
	if !ok {
		return "", false, nil
	}
	return text, true, nil
}

// QueueRequeue puts a failed attempt back at the head of the topic: the
// retry is the next message the loop sees, as LPUSH is in the Node runtime.
func (io *IO) QueueRequeue(topic, text string) error {
	client := queueConnection()
	if client == nil {
		return ErrNoQueue
	}
	_, err := client.call("LPUSH", queuePrefix+topic, text)
	return err
}

// QueueDead appends a message to the topic's dead letter, where
// io.queueDead reads it in both runtimes.
func (io *IO) QueueDead(topic, text string) error {
	client := queueConnection()
	if client == nil {
		return ErrNoQueue
	}
	_, err := client.call("RPUSH", queuePrefix+topic+":dead", text)
	return err
}

// QueueDeadLetter is one line of a topic's dead letter as the contract
// declares it: the payload, the attempt count and the last error. A plain
// line that is not an envelope is a payload with no retry history, the
// reading the Node and Python kits make.
type QueueDeadLetter struct {
	Payload   any    `json:"payload"`
	Attempts  int    `json:"attempts"`
	LastError string `json:"lastError"`
}

func queueDeadEntry(line string) QueueDeadLetter {
	var record map[string]any
	if err := json.Unmarshal([]byte(line), &record); err == nil && record != nil {
		if payload, ok := record["payload"]; ok {
			entry := QueueDeadLetter{Payload: payload}
			if attempts, ok := record["attempts"].(float64); ok {
				entry.Attempts = int(attempts)
			}
			if lastError, ok := record["lastError"].(string); ok {
				entry.LastError = lastError
			}
			return entry
		}
	}
	return QueueDeadLetter{Payload: line}
}

// queueDeadLines reads a whole dead letter list: LLEN then LRANGE, two
// commands the memory store answers under KV_DRIVER=memory as well.
func queueDeadLines(client *KV, topic string) ([]string, error) {
	key := queuePrefix + topic + ":dead"
	reply, err := client.call("LLEN", key)
	if err != nil {
		return nil, err
	}
	count, ok := reply.(int64)
	if !ok || count <= 0 {
		return nil, nil
	}
	reply, err = client.call("LRANGE", key, "0", strconv.FormatInt(count-1, 10))
	if err != nil {
		return nil, err
	}
	items, ok := reply.([]any)
	if !ok {
		return nil, nil
	}
	lines := make([]string, 0, len(items))
	for _, item := range items {
		if line, ok := item.(string); ok {
			lines = append(lines, line)
		}
	}
	return lines, nil
}

// QueueDeadLetters reads the topic's dead letter list — the Node io.dead
// answer, spelled for a Go body. Entries keep the wire order.
func (io *IO) QueueDeadLetters(topic string) ([]QueueDeadLetter, error) {
	client := queueConnection()
	if client == nil {
		return nil, ErrNoQueue
	}
	lines, err := queueDeadLines(client, topic)
	if err != nil {
		return nil, err
	}
	entries := make([]QueueDeadLetter, 0, len(lines))
	for _, line := range lines {
		entries = append(entries, queueDeadEntry(line))
	}
	return entries, nil
}

// QueueDrop takes the first dead letter carrying payload out of the list,
// as io.drop does in Node and Python: false when no line carries it. The
// payload compares as JSON, so a map, a slice or a scalar matches the
// line the publisher wrote.
func (io *IO) QueueDrop(topic string, payload any) (bool, error) {
	client := queueConnection()
	if client == nil {
		return false, ErrNoQueue
	}
	lines, err := queueDeadLines(client, topic)
	if err != nil {
		return false, err
	}
	wanted, err := json.Marshal(payload)
	if err != nil {
		return false, err
	}
	for _, line := range lines {
		carried, err := json.Marshal(queueDeadEntry(line).Payload)
		if err != nil || string(carried) != string(wanted) {
			continue
		}
		removed, err := client.call("LREM", queuePrefix+topic+":dead", "1", line)
		if err != nil {
			return false, err
		}
		count, _ := removed.(int64)
		return count > 0, nil
	}
	return false, nil
}