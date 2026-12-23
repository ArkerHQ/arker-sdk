// Package clock is the time the client waits by. Tests replace it, so that they
// can check waits of minutes at once.
package clock

import "time"

var (
	Now   = time.Now
	After = time.After
)
