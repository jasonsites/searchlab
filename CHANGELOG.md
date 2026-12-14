# Change Log

## Unreleased — SearchLab

- Replace the root Elasticsearch/Kibana Compose stack with a CLI that runs
  OpenSearch and Dashboards 3.10.0 in persistent local workspaces.
- Bundle a sample catalog and commands to inspect indices and run queries
  without AWS credentials.
- Keep Amazon OpenSearch Service discovery and cloning available through a
  private `search-auth-proxy:local` container and temporary credentials.
  Tested offline only. The stock image does not include `analysis-phonetic`;
  known incompatible clones are blocked rather than changing their analyzers.

<a name="0.1.2"></a>
## [0.1.2](https://github.com/jasonsites/docker-es-kibana/compare/v0.1.1...v0.1.2) (2018-07-26)


### Bug Fixes

* exposes elasticsearch port to give non-kibana clients access ([b84f625](https://github.com/jasonsites/docker-es-kibana/commit/b84f625))
* parameterizes the elasticsearch and kibana images used for setting up the environment ([59e550a](https://github.com/jasonsites/docker-es-kibana/commit/59e550a))
* removed image defaults ([768635e](https://github.com/jasonsites/docker-es-kibana/commit/768635e))
* updates proxy-es-aws to v0.1.3 ([e189882](https://github.com/jasonsites/docker-es-kibana/commit/e189882))
* updates proxy-es-aws to v0.1.4 ([8b6f698](https://github.com/jasonsites/docker-es-kibana/commit/8b6f698))
* updates README for direction on how to use open source versions of es/kb ([22debaa](https://github.com/jasonsites/docker-es-kibana/commit/22debaa))
* **security:** removes package vulnerabilities ([fa57ac1](https://github.com/jasonsites/docker-es-kibana/commit/fa57ac1))



<a name="0.1.1"></a>
## [0.1.1](https://github.com/jasonsites/docker-es-kibana/compare/v0.1.0...v0.1.1) (2018-01-08)


### Bug Fixes

* adds a defined docker network to avoid dynamic proxy ip ([64493d3](https://github.com/jasonsites/docker-es-kibana/commit/64493d3))



<a name="0.1.0"></a>
# 0.1.0 (2018-01-08)
