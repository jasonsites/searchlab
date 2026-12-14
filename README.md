# SearchLab

Run OpenSearch and Dashboards locally and experiment with a sample catalog.
No AWS account, proxy, or source data required. The CLI manages Docker Compose
from any directory and keeps your data between runs.

You can also [copy an index from Amazon OpenSearch Service](#remote-indices).
That workflow is experimental and has only been tested against a local fixture.

## Local quickstart

Use Node.js 26 with npm, a local Docker Engine 28+ with the Compose plugin
(`docker compose` with `--wait` support), and at least 4 GB of memory available
to Docker. On Linux, check that `vm.max_map_count` is at least `262144`.
Leave host ports 9200 and 5601 free.

The CLI is not published. From the checkout, build and install it once:

```sh
npm ci
npm pack
npm install -g ./jasonsites-searchlab-0.2.0-dev.0.tgz
```

Then run these commands from any directory. Docker downloads the OpenSearch
and Dashboards 3.10.0 images on first use.

```sh
searchlab up
searchlab demo
searchlab query products --text "running shoes"
searchlab dashboard
```

Run `searchlab down` when finished. Next time, run `searchlab up` and query
`products` directly. `searchlab demo` won't overwrite an existing index.

## Try a field boost

The demo creates `products` with ten fictional products. Notice that a gym bag
matches because its description mentions running shoes. To favor products
whose **names** match, save this as `boosted.json`:

```json
{
  "query": {
    "multi_match": {
      "query": "running shoes",
      "fields": ["name^3", "description"]
    }
  }
}
```

```sh
searchlab query products --file boosted.json
searchlab index inspect products
searchlab index list --json
```

For interactive queries, open **Dev Tools** in Dashboards and run
`GET products/_search` with the same JSON body. `searchlab dashboard --url`
prints the address without launching a browser.

SearchLab binds the API to `http://127.0.0.1:9200` and Dashboards to
`http://127.0.0.1:5601`. **Security plugins are disabled** for local use.
Other local processes and containers on the project network can read or change
the data. Use a trusted local machine, not a remote Docker daemon or public host.

## Switch projects without losing data

The `default` workspace is created automatically. Selection applies to all
terminals for the current user. Only one workspace runs at a time.

```sh
searchlab workspace create ecommerce
searchlab workspace list
searchlab down
searchlab workspace use ecommerce
searchlab up
searchlab dataset list
searchlab dataset inspect ecommerce
searchlab dataset load ecommerce --as catalog
searchlab down
```

`workspace create` does not select or start anything. `workspace use` refuses
to switch away from a running workspace. `down` removes the containers and
network, **not** the Docker volume. Select `default` and run `up` again to
return to `products`. A dataset load never replaces an existing index.

Workspace identities live in `~/.config/searchlab/workspaces/`. Keep these
files: their Compose project names connect each workspace to its volume.
`~/.local/state/searchlab/` holds the selection and operation lock. Upgrading
or uninstalling the npm package does not delete workspace data.

## Remote indices

**Optional, experimental.** The CLI uses a private, short-lived signing proxy
for discovery, inspection and cloning. Only the local cluster receives writes.
The offline tests exercise this path, not live AWS authorization or domain
compatibility. Skip this section for local development.

Use an authorized **Amazon OpenSearch Service managed domain** (`es`), not a
Serverless collection. Use a trusted Docker daemon with network access to the
domain. If your stack predates remote support, run `searchlab down` and
`searchlab up` once to apply the private network and reindex allowlist.

Set `DOMAIN_ORIGIN` to the managed domain HTTPS origin and `DOMAIN_REGION`
to its signing region. Save the connection in the selected workspace.
These commands don't need Docker or credentials:

```sh
searchlab remote add staging --endpoint "$DOMAIN_ORIGIN" --region "$DOMAIN_REGION"
searchlab remote list
```

SearchLab checks the AWS service and region in standard domain names. For a
custom DNS name, first verify that the exact HTTPS origin belongs to your
managed domain, then add `--allow-custom-endpoint` to `remote add`. The
origin will receive signed requests **including the AWS session token**.
Approval applies only to that saved origin. Remove and re-add previously
saved custom connections to approve them. The flag does not allow Serverless
or override a mismatched AWS region.

For live reads, check `docker image inspect search-auth-proxy:local`. If
missing, preload the tested image on this daemon. Developers with the modern
proxy checkout can build it manually at the merged revision `1efd6a1` or a
compatible successor using `docker build -t search-auth-proxy:local /path/to/search-auth-proxy`.
SearchLab never pulls or builds the signer.

Export an existing temporary session in your shell: `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, if available,
`AWS_CREDENTIAL_EXPIRATION` (ISO 8601 with timezone). Never put credentials
in a command argument or workspace file. Export a fresh session before a
long copy; environment credentials cannot refresh. The proxy gets no host
profile files or SSO cache. Docker administrators can inspect its environment
until the command removes it.

Grant only source reads: domain root, index discovery (`_cat/indices`),
index settings and mappings, count, search and scroll, including clearing
scroll contexts (`DELETE /_search/scroll`). No index writes or deletes are
needed. The signer has no host port, but it trusts its callers. Don't attach
untrusted containers or give untrusted local users access to this stack.
Loopback bindings limit inbound access, not container egress. Local CLI
requests bypass HTTP proxies; the signer needs outbound access to the domain.

```sh
# Discovery needs Docker but does not start the search stack.
searchlab remote indices staging
searchlab remote inspect staging products

searchlab up
searchlab clone products --from staging --as sample --limit 1000 --dry-run
searchlab clone products --from staging --as sample --limit 1000
searchlab clone products --from staging --as baseline
searchlab query baseline --text "running shoes"
searchlab dashboard
searchlab remote remove staging
```

Use one concrete user index, not an alias or wildcard. `--as` defaults to
the source name. A limit is a cap, not a random sample. Preview reports the
planned definition and blockers without creating an index. The copy keeps
document IDs, mappings and portable settings including analysis, with one
local shard and no replicas. It does not copy aliases, allocation rules,
ingest pipelines or generated identifiers. Use a stable source: if the count
changes during copying, verification can fail.

SearchLab creates the destination first, then submits a request like this
to **local** OpenSearch while the signer is running:

```json
{
  "source": {
    "remote": { "host": "http://search-auth-proxy:9200" },
    "index": "products",
    "size": 100
  },
  "dest": { "index": "sample", "op_type": "create" },
  "max_docs": 1000
}
```

In Dashboards Dev Tools, try `GET baseline/_search?q=shoes`. Removing a
remote forgets the connection only. No existing index is replaced. If the
source denies a request, check the session, region and read permissions.
The [legacy Elasticsearch stack](https://github.com/jasonsites/searchlab/tree/84fd3868c629b2ac08c44cc08b5685bb8dbb5af3)
installed `analysis-phonetic`. The stock OpenSearch image does not include it.
Check `issues` in the inspection and dry-run output before cloning. SearchLab
blocks known incompatible analysis rather than dropping it. Disabled or filtered
`_source` cannot reproduce the original index. If a local index template
matches the destination, choose another `--as` name so the template cannot
change your copy. Don't change templates or indices while a clone is running.

A failed or interrupted copy can leave an incomplete local index. Inspect
it with `searchlab index inspect <name>` and retry under a new name.
After a forced process kill, run `searchlab down` to remove any leftover
signer. The next remote read or switch away also checks for a stale signer.

## Diagnostics

```sh
searchlab status
searchlab logs opensearch
searchlab logs dashboards --follow
```

- If Docker is unavailable, `status` reports `unknown`, not `stopped`.
  Check `docker ps` and `docker compose version`.
- For startup failures, check the ports, Docker memory, and service logs.
  After correcting a conflict, run `searchlab down` and `searchlab up`.
- Use `--json` on non-streaming commands for scripts. Exit codes are `0`
  for success, `1` for operational errors, and `2` for invalid usage.

## Development

After `npm ci`, run the following checks without AWS credentials or a proxy:

```sh
npm run typecheck
npm run build
npm run lint
npm run format:check
npm test
npm run test:release
```

TypeScript 7 ships the native Go compiler as `tsc`. Tests use Vitest;
linting and formatting use Oxlint and Oxfmt. The release check builds and
installs the tarball under a temporary prefix and exercises Docker with
disposable workspaces. Stop any existing SearchLab stack before running it.

To check the AWS import path **offline**, preload `search-auth-proxy:local`
as described under [Remote indices](#remote-indices), then run
`npm run test:remote` **after** `test:release` finishes. Both suites use the
same ports. The remote suite uses dummy credentials and an isolated HTTP
source fixture, not AWS. Only the test harness redirects the example HTTPS origin.

## License

[MIT](LICENSE.md)
