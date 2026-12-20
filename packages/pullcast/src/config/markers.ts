/** What the config walk keeps in place of code: functions for the GitHub Action, and plugin factory calls. */

export class FunctionMarker {
  readonly source: string
  readonly line: number

  constructor(source: string, line: number) {
    this.source = source
    this.line = line
    Object.freeze(this)
  }
}

export class PluginCall {
  readonly name: string
  readonly options: ConfigValue

  constructor(name: string, options: ConfigValue) {
    this.name = name
    this.options = options
    Object.freeze(this)
  }
}

export type ConfigValue =
  string | number | boolean | null | ConfigValue[] | { [key: string]: ConfigValue } | FunctionMarker | PluginCall
