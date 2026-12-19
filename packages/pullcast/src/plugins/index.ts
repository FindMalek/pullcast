import { PluginCall } from "../config/markers.ts"

/** A QR code of the preview URL in the comment. */
export function qr(): PluginCall {
  return new PluginCall("qr", null)
}

/** Screenshots of the listed paths, taken by the GitHub Action. */
export function screenshot(options: { paths: Array<`/${string}`> }): PluginCall {
  return new PluginCall("screenshot", { paths: [...options.paths] })
}
