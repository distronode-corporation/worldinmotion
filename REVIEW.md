# Review instructions

Failure in worldinmotion means plaintext or key material leaks (to a log, an error, a file with loose modes, or the relay), or one session can act as another. That's always Important.

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When canonical encoding, signatures, key derivation, nonces or the roster chain (`packages/protocol/src/`) changes, check that the signature still covers every field and nonces never repeat.
- Read SECURITY.md before judging anything security-shaped; it states what this repo protects.
- Skip lockfiles, generated code (`packages/client/dist/wim.mjs`), test vectors (`packages/protocol/vectors/`), and anything CI already checks.
- Style and naming are a Nit. Report five of those at most.
