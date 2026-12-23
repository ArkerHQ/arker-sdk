package arker

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/ArkerHQ/arker-sdk/go/internal/clock"
)

// Retry bounds the client. A field left at zero keeps its default. Attempts is
// the total wire attempts; 1 disables it. MaxDelay, when set, also caps the wait
// the server asks for.
type Retry struct {
	Attempts  int
	BaseDelay time.Duration
	MaxDelay  time.Duration
	Jitter    time.Duration
}

// Options configures a Client. Only APIKey is required, and it falls back to
// ARKER_API_KEY.
//
// Placement: BaseURL fully determines routing, so Provider and Region are
// ignored when it is set. Supply either BaseURL or both Provider and Region --
// org-wide calls (ListVMs, ListRuns, ListRegions, Whoami) reach the control
// plane without placement, everything else needs it.
type Options struct {
	APIKey         string
	BaseURL        string
	ControlBaseURL string
	Provider       string
	Region         string
	HTTPClient     *http.Client
	Retry          *Retry
}

// Client talks to one Arker deployment.
type Client struct {
	apiKey     string
	baseURL    string
	controlURL string
	// pinned is a base URL other than the public control plane: VMs are never
	// readdressed away from it.
	pinned   bool
	provider string
	region   string
	http     *http.Client
	retry    Retry
	hintCap  time.Duration // an explicit Retry.MaxDelay
}

// New builds a Client.
func New(opts Options) (*Client, error) {
	key := firstNonEmpty(opts.APIKey, os.Getenv("ARKER_API_KEY"))
	if key == "" {
		return nil, errors.New("arker: APIKey is required; pass APIKey or set ARKER_API_KEY")
	}
	base := firstNonEmpty(opts.BaseURL, os.Getenv("ARKER_BASE_URL"))
	pinned := base != "" && trimURL(base) != trimURL(DefaultControlBaseURL)
	provider, region := opts.Provider, opts.Region
	if base != "" {
		provider, region = "", ""
	} else {
		provider = firstNonEmpty(provider, os.Getenv("ARKER_PROVIDER"))
		region = firstNonEmpty(region, os.Getenv("ARKER_REGION"))
		if (provider == "") != (region == "") {
			return nil, errors.New("arker: Provider and Region are required together unless BaseURL is supplied")
		}
		if provider != "" {
			base = computeBaseURL(provider, region)
		}
	}
	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = defaultHTTPClient()
	}
	var retry Retry
	if opts.Retry != nil {
		retry = *opts.Retry
	}
	hintCap := retry.MaxDelay
	retry = Retry{
		Attempts:  max(cmp.Or(retry.Attempts, defaultAttempts), 1),
		BaseDelay: cmp.Or(retry.BaseDelay, defaultBaseDelay),
		MaxDelay:  cmp.Or(retry.MaxDelay, defaultMaxDelay),
		Jitter:    cmp.Or(retry.Jitter, defaultJitter),
	}
	return &Client{
		apiKey:     key,
		baseURL:    trimURL(base),
		controlURL: trimURL(firstNonEmpty(opts.ControlBaseURL, os.Getenv("ARKER_CONTROL_BASE_URL"), DefaultControlBaseURL)),
		pinned:     pinned,
		provider:   provider,
		region:     region,
		http:       httpClient,
		retry:      retry,
		hintCap:    hintCap,
	}, nil
}

// BaseURL is the regional endpoint this client forks and runs against.
func (c *Client) BaseURL() (string, error) {
	if c.baseURL == "" {
		return "", errors.New("arker: no placement configured; set ARKER_PROVIDER and ARKER_REGION, or pass Options{Provider, Region} or Options{BaseURL}")
	}
	return c.baseURL, nil
}

// ControlBaseURL is the org-wide endpoint, always configured.
func (c *Client) ControlBaseURL() string { return c.controlURL }

// Provider and Region report the configured placement, empty when BaseURL was
// given directly.
func (c *Client) Provider() string { return c.provider }
func (c *Client) Region() string   { return c.region }

// call is one API request. Base empty means the client's regional endpoint.
type call struct {
	method  string
	path    string
	base    string
	body    any
	key     string // Idempotency-Key, bound once so every retry presents it
	headers map[string]string
	out     any
	// repeatable marks a POST that cannot act twice: a read (the sync `read`
	// and `manifest` ops), or a fork, whose key names the VM it made.
	repeatable bool
	// queueing is the caller's QueueingTimeout: attempts go on until it ends.
	queueing *int
}

func (c *Client) get(ctx context.Context, base, path string, out any) (int, error) {
	return c.do(ctx, call{method: http.MethodGet, path: path, base: base, out: out})
}

func (c *Client) control(ctx context.Context, path string, out any) (int, error) {
	return c.get(ctx, c.controlURL, path, out)
}

// do performs one API call with retries.
func (c *Client) do(ctx context.Context, cl call) (int, error) {
	base := cl.base
	if base == "" {
		var err error
		if base, err = c.BaseURL(); err != nil {
			return 0, err
		}
	}
	var payload []byte
	if cl.body != nil {
		var err error
		if payload, err = json.Marshal(cl.body); err != nil {
			return 0, fmt.Errorf("arker: encode request: %w", err)
		}
	}
	repeatable := cl.repeatable || cl.method == http.MethodGet || cl.method == http.MethodHead
	var window time.Time
	if cl.queueing != nil && *cl.queueing > 0 && c.retry.Attempts > 1 {
		window = clock.Now().Add(time.Duration(*cl.queueing) * time.Second)
	}

	for attempt := 0; ; attempt++ {
		status, raw, err := c.send(ctx, base, cl, payload)
		var apiErr *Error
		again := repeatable
		if err == nil {
			if status < http.StatusBadRequest {
				if cl.out != nil && len(bytes.TrimSpace(raw)) > 0 {
					if err := json.Unmarshal(raw, cl.out); err != nil {
						return status, fmt.Errorf("arker: decode response: %w", err)
					}
				}
				return status, nil
			}
			apiErr = decodeError(status, raw)
			apiErr.IdempotencyKey = cl.key
			err = apiErr
			// A mutation is sent again only when it cannot act twice: it is
			// repeatable, the server did no work, or it carries an idempotency key
			// and the server does not say work may have started. Every SDK follows
			// this rule; tests/request-cases.json is the shared definition.
			again = retryable(apiErr) && (repeatable || neverStarted(apiErr) || cl.key != "" && apiErr.work() == "")
		}
		if !again || !c.backoff(ctx, attempt, apiErr, window) {
			switch {
			case apiErr != nil:
				return status, apiErr
			case ctx.Err() != nil:
				return status, ctx.Err()
			case !repeatable:
				return status, &UnknownOutcomeError{cl.method, cl.path, cl.key, err}
			}
			return status, err
		}
		if !window.IsZero() {
			// The next attempt queues for what is left of the window. The API
			// leaves this field out of what an idempotency key names.
			left := max(1, int(math.Ceil(window.Sub(clock.Now()).Seconds())))
			if payload, err = withField(payload, "queueing_timeout", left); err != nil {
				return status, err
			}
		}
	}
}

// withField returns a JSON object with one field set.
func withField(object []byte, name string, value any) ([]byte, error) {
	var fields map[string]any
	decoder := json.NewDecoder(bytes.NewReader(object))
	decoder.UseNumber()
	if err := decoder.Decode(&fields); err != nil {
		return nil, err
	}
	fields[name] = value
	return json.Marshal(fields)
}

func (c *Client) send(ctx context.Context, base string, cl call, payload []byte) (int, []byte, error) {
	var reader io.Reader
	if payload != nil {
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, cl.method, base+cl.path, reader)
	if err != nil {
		return 0, nil, err
	}
	c.auth(req.Header)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cl.key != "" {
		// Not in Go's own spelling of the name: with that, net/http itself sends
		// a request again when the connection drops after it was sent.
		req.Header["Idempotency-key"] = []string{cl.key}
	}
	for k, v := range cl.headers {
		req.Header.Set(k, v)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	return drain(resp)
}

func (c *Client) auth(h http.Header) {
	// A malformed "Bearer " with no token is worse than no header: a gateway
	// can reject it where an anonymous request would pass. DiscoverRegions
	// reads the public catalog with no key at all.
	if c.apiKey != "" {
		h.Set("Authorization", "Bearer "+c.apiKey)
	}
	h.Set("User-Agent", "arker-go/"+Version)
}

func drain(resp *http.Response) (int, []byte, error) {
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	return resp.StatusCode, raw, err
}

// retryable reports whether the same request could succeed later.
func retryable(err *Error) bool {
	switch err.StatusCode {
	case http.StatusConflict:
		return err.RetryAfter != nil
	case http.StatusRequestTimeout:
		return true
	case http.StatusTooManyRequests:
		return err.Code != "quota_exceeded"
	}
	return err.StatusCode >= http.StatusInternalServerError
}

// neverStarted reports whether the API says the request did no work.
func neverStarted(err *Error) bool {
	var details struct {
		Limiter string `json:"limiter"`
	}
	_ = json.Unmarshal(err.Details, &details)
	return err.work() == "not_started" || err.Code == "request_timeout" || err.Code == "rate_limited" && details.Limiter == "arker"
}

// backoff waits before the next attempt, for as long as the server's
// retry_after_seconds says if it does: it knows about capacity, the client does
// not. An explicit Retry.MaxDelay caps that. False if there is no next attempt,
// because the attempts or the queueing window ran out or the context ended.
func (c *Client) backoff(ctx context.Context, attempt int, err *Error, window time.Time) bool {
	delay := min(time.Duration(float64(c.retry.BaseDelay)*math.Pow(2, float64(min(attempt, 32)))), c.retry.MaxDelay)
	if err != nil && err.RetryAfter != nil {
		delay = time.Duration(*err.RetryAfter * float64(time.Second))
		if c.hintCap > 0 {
			delay = min(delay, c.hintCap)
		}
	}
	if c.retry.Jitter > 0 {
		delay += rand.N(c.retry.Jitter)
	}
	if window.IsZero() && attempt+1 >= c.retry.Attempts || !window.IsZero() && !clock.Now().Add(delay).Before(window) {
		return false
	}
	select {
	case <-ctx.Done():
		return false
	case <-clock.After(delay):
		return true
	}
}

// errorBody is an API error on the wire.
type errorBody struct {
	Details    json.RawMessage  `json:"details"`
	Code       string           `json:"code"`
	Message    string           `json:"message"`
	Retryable  *bool            `json:"retryable"`
	RetryAfter *float64         `json:"retry_after_seconds"`
	RequestID  string           `json:"request_id"`
	Recovery   *RecoveryContext `json:"recovery"`
}

func (b errorBody) decode(status int) *Error {
	if after := b.RetryAfter; after != nil && (*after < 0 || *after != math.Trunc(*after)) {
		b.RetryAfter = nil // the API sends whole seconds
	}
	return &Error{
		StatusCode: status, Code: b.Code, Message: b.Message, Details: b.Details,
		Retryable: b.Retryable, RetryAfter: b.RetryAfter, RequestID: b.RequestID, Recovery: b.Recovery,
	}
}

func decodeError(status int, raw []byte) *Error {
	var envelope struct {
		Error errorBody `json:"error"`
	}
	if json.Unmarshal(raw, &envelope) != nil || envelope.Error.Code == "" {
		envelope.Error = errorBody{Code: "internal"}
	}
	if envelope.Error.Message == "" {
		envelope.Error.Message = strings.TrimSpace(string(raw))
	}
	return envelope.Error.decode(status)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func defaultHTTPClient() *http.Client { return &http.Client{Timeout: defaultTimeout} }

func trimURL(v string) string { return strings.TrimRight(strings.TrimSpace(v), "/") }
