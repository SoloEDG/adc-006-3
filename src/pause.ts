/**
 * Pause / resume entry point for ADC-006 draft rounds.
 *
 * The checkpoint machine, equivalence verifier and recovery benchmark live in
 * `./domain` alongside the deterministic simulator; this module re-exports them
 * under the feature-oriented name so tests and integrations can import either
 * `./domain` or `./pause`.
 */
export * from './domain'
