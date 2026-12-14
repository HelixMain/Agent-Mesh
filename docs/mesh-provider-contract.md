# Provider-selection contract (§5, consumer side)

Read-only by design: this repo declares what it needs from a provider
registry and validates a supplied config. It does **not** implement a
registry. OMO and card-protocol own the registry shape; Agent-Mesh is a
consumer that fails closed on anything it cannot trust.

Code: `src/services/mesh/providerContract.ts` (`validateProviderConfig`).

## What Agent-Mesh needs per door

| Field | Why Agent-Mesh needs it |
|---|---|
| `providerId` | Stable registry key; the consumer allowlist decides which ids it will use. |
| `door` | `agent-mesh-native` or `meshenger-compat`; selects the signalling adapter and its card protocol. |
| `relayUrls` | The relays that carry signalling for this door. Shipped defaults stay primal + nos.lol unless a provider is explicitly selected. |
| `turn` | TURN URLs plus an optional HTTPS credential URL. `null` means direct media only (STUN still used). |
| `capabilities` | `audio`, `videoSend`, `videoReceive`, `chat`, `trickleIce`, `storeAndForward`. A text-only provider must say `audio: false`. |
| `endpoint` (optional) | Direct `host:port` for a LAN-only provider with no relay. |
| `version` | Schema version, currently `1`. An unknown version is refused. |

## Validation rules (all fail closed)

- Unknown or empty `providerId` → error, and **no provider is returned**.
  There is no default provider and no fallback id.
- Unknown `door` or `version` → error.
- Empty `relayUrls` → error. `wss://` is required; `ws://` is allowed only
  for loopback or private LAN hosts and produces a warning.
- Duplicate relays are de-duplicated with a warning.
- TURN URLs must be `turn:` or `turns:`. `credentialUrl` must be `https://`
  (plain `http://` is accepted only on loopback, with a warning).
- `capabilities` must have exactly the six boolean keys. The Meshenger door
  cannot declare `trickleIce` (the wire has no trickle channel); that is an
  error, not a warning.
- A provider that declares `audio: false` is accepted but warned: calls
  through it will be refused by the room, which is the intended behaviour
  for a text-only door.

## Example (native door)

```json
{
  "version": 1,
  "providerId": "agent-mesh-default",
  "displayName": "Agent-Mesh default",
  "door": "agent-mesh-native",
  "relayUrls": ["wss://relay.primal.net", "wss://nos.lol"],
  "turn": {
    "urls": ["turn:turn.example.org:3478?transport=udp"],
    "credentialUrl": "https://turn.example.org/creds"
  },
  "capabilities": {
    "audio": true, "videoSend": true, "videoReceive": true,
    "chat": true, "trickleIce": true, "storeAndForward": false
  }
}
```

## Example (Mesh-Voice LAN provider)

```json
{
  "version": 1,
  "providerId": "mesh-voice-lan",
  "door": "meshenger-compat",
  "relayUrls": ["wss://relay.primal.net", "wss://nos.lol"],
  "turn": null,
  "capabilities": {
    "audio": true, "videoSend": false, "videoReceive": true,
    "chat": true, "trickleIce": false, "storeAndForward": false
  },
  "endpoint": "192.168.1.20:10001"
}
```

## What is intentionally not here

- No registry client, no HTTP fetch, no credentials storage. The consumer
  passes a config plus its own allowlist of known ids.
- No automatic trust of a provider that merely looks plausible: the id must
  be on the allowlist, and the door's wire facts must match.
- No store-and-forward promise: every current provider reports
  `storeAndForward: false`.

Tests: `tests/mesh-provider-contract.test.ts` (10 cases: valid config,
unknown id, unknown door, bad version, plain ws, loopback ws, bad TURN
credential URL, Meshenger trickle claim, text-only warning, case handling).
