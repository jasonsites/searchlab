# SearchLab glossary

**Workspace** — A named environment for search experiments with its own settings
and index data. Two workspaces can have an index with the same name but
different documents and mappings.

**Active workspace** — The **workspace** that SearchLab commands target. The
initial selection is `default`, and the selection follows the user across
working directories.

**Running workspace** — A **workspace** whose local search stack is running.
Any number of workspaces can be saved, but at most one can run at a time.

**Remote** — A named connection in a **workspace** that identifies an Amazon
OpenSearch Service managed domain and its region. It does not include credentials.

**Clone** — A new local index copied from one source index on a **remote**.
It preserves document IDs and may contain a limited subset of the source.
It does not stay synchronized with the source.
