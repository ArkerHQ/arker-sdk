package arker

import (
	"context"
	"fmt"
	"net/http"
)

// RenamePool renames a pool; a nil name removes it.
func (c *Client) RenamePool(ctx context.Context, poolID string, name *string) (*Pool, error) {
	var out Pool
	_, err := c.do(ctx, call{method: http.MethodPatch, path: "/v1/pools/" + segment(poolID), body: map[string]*string{"name": name}, out: &out})
	return &out, err
}

// AddPoolCommitment reads then replaces commitments. Serialize concurrent edits.
func (c *Client) AddPoolCommitment(ctx context.Context, poolID string, commitment PoolCommitment) (*Pool, error) {
	pool, err := c.GetPool(ctx, poolID)
	if err != nil {
		return nil, err
	}
	if pool.Type != "managed" {
		return nil, fmt.Errorf("arker: %s pools do not support commitments", pool.Type)
	}
	commitments := append(pool.Commitments, commitment)
	return c.UpdatePool(ctx, poolID, UpdatePoolRequest{Commitments: &commitments})
}
