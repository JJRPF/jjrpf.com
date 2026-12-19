# jjrpf.com

## Text & script drop (`/d`)

Small UTF-8 text/script drop endpoint implemented in [`worker/drop.js`](worker/drop.js).

- **Storage**: `env.DROPS || env.STATUS` KV namespace with key prefix `drop:`.
- **Auth**: `Authorization: Bearer <token>` matched in constant time against `env.DROP_TOKEN || env.STATUS_TOKEN`. Listing (`GET /d`) also requires auth. Only `GET /d/<name>` and `HEAD /d/<name>` are public.
- **Limits**: max `1 MiB` (`1048576` bytes) valid UTF-8 text. Names must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/` and cannot contain `..`.
- **TTL**: optional `?ttl=<seconds>`. Default is `604800` (7 days). Pass `ttl=0` or `ttl=never` for no expiration, or an integer from `60` to `2592000` (30 days).
- **Headers**: responses include `cache-control: no-store`, `x-content-type-options: nosniff`, and `x-robots-tag: noindex`. `GET`/`HEAD /d/<name>` also include `x-drop-sha256`.

### Upload (named path)

```sh
curl -fsS -X PUT \
  -H "Authorization: Bearer $STATUS_TOKEN" \
  --data-binary @script.sh \
  "https://jjrpf.com/d/setup.sh"
```

With an explicit TTL (e.g., 1 hour, or `ttl=never`):

```sh
curl -fsS -X PUT \
  -H "Authorization: Bearer $STATUS_TOKEN" \
  --data-binary @script.sh \
  "https://jjrpf.com/d/setup.sh?ttl=3600"
```

Using `grove secret run`:

```sh
grove secret run --env STATUS_TOKEN --reason "Upload drop to jjrpf.com" -- \
  sh -c 'curl -fsS -X PUT -H "Authorization: Bearer $STATUS_TOKEN" --data-binary @script.sh https://jjrpf.com/d/setup.sh'
```

### Upload (random 12-char slug)

```sh
# Random slug
curl -fsS -X POST \
  -H "Authorization: Bearer $STATUS_TOKEN" \
  --data-binary @script.sh \
  "https://jjrpf.com/d"

# With sanitized extension (?ext=) or explicit name (?name=)
curl -fsS -X POST \
  -H "Authorization: Bearer $STATUS_TOKEN" \
  --data-binary @script.sh \
  "https://jjrpf.com/d?ext=sh"
```

### Fetch (public, no auth)

```sh
curl -fsSL https://jjrpf.com/d/setup.sh
```

Check headers / SHA-256 without downloading the body:

```sh
curl -fsSI https://jjrpf.com/d/setup.sh
```

### List active drops (auth required)

```sh
curl -fsS -H "Authorization: Bearer $STATUS_TOKEN" https://jjrpf.com/d

grove secret run --env STATUS_TOKEN --reason "List drops on jjrpf.com" -- \
  sh -c 'curl -fsS -H "Authorization: Bearer $STATUS_TOKEN" https://jjrpf.com/d'
```

### Delete a drop (auth required)

```sh
curl -fsS -X DELETE -H "Authorization: Bearer $STATUS_TOKEN" https://jjrpf.com/d/setup.sh

grove secret run --env STATUS_TOKEN --reason "Delete drop on jjrpf.com" -- \
  sh -c 'curl -fsS -X DELETE -H "Authorization: Bearer $STATUS_TOKEN" https://jjrpf.com/d/setup.sh'
```

## Tests

```sh
node --test worker/*.test.mjs
```
