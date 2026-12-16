# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/todoforai/voiceloop/security/advisories/new). Do not open a public issue for a suspected vulnerability.

Include:

- affected version or commit;
- environment and configuration;
- reproduction steps or proof of concept;
- expected impact;
- logs with tokens, credentials, and personal data removed.

We will review the report, coordinate a fix, and agree on disclosure timing with the reporter. Please allow reasonable time to investigate before public disclosure.

## Scope

The browser library and demo, including microphone/audio handling and LLM, STT, and TTS provider integration. Never ship provider secret keys in browser code; use a proxy.
