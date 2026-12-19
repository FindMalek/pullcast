import { SpecError } from "../orchestrator/spec.ts"

/** The repo archive is unusable as a build source (too big, corrupt, hostile); retrying the same commit cannot help. */
export class SourceError extends SpecError {}
