import { PluginCall } from "../config/markers.ts"

/** A PNG QR code of each app's preview URL, made by the GitHub Action, not the server. */
export function qr(): PluginCall {
  return new PluginCall("qr", null)
}

/** Screenshots of the listed paths, taken by the GitHub Action. */
export function screenshot(options: { paths: Array<`/${string}`> }): PluginCall {
  return new PluginCall("screenshot", { paths: [...options.paths] })
}
