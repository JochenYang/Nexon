/**
 * Request-copy image limiting now lives in the shared media module so the low-water policy,
 * placeholder text and degradation reasons match every provider and the attachment/agent paths.
 * This file stays as the provider-facing import for existing callers.
 */

export { limitRequestImages, type ImageLimitResult } from "../media.js";
