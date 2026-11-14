// The frozen block's bytes. One renderer for every client and the API (@strata/contracts/render): sorted by _id, no
// timestamps, no counters, no scores, so the same memories give the same bytes wherever and whenever they're rendered.
// This file only names it for the plugin; never render the block any other way.
export { type RenderableMemory, renderFrozen } from "@strata/contracts/render";
