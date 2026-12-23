package arker

import "context"

// DiscoverRegions reads the public placement catalog with no credentials and no
// placement configured. controlBaseURL may be empty for the default.
func DiscoverRegions(ctx context.Context, controlBaseURL string) ([]RegionPlacement, error) {
	c := &Client{
		http:       defaultHTTPClient(),
		retry:      Retry{defaultAttempts, defaultBaseDelay, defaultMaxDelay, defaultJitter},
		controlURL: trimURL(firstNonEmpty(controlBaseURL, DefaultControlBaseURL)),
	}
	return c.ListRegions(ctx)
}
