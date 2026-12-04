# ⚡ Jet Spark

A database IDE for Windows, as a desktop app or in your browser. The backend is Python (Flask + SQLAlchemy) and the editor is CodeMirror.

## Desktop app (no Python needed)

Unzip `JetSpark-windows.zip` and run **Jet Spark.exe**. It opens in its own window and needs nothing else installed. It uses Microsoft Edge WebView2, which is part of Windows 10 and 11. Only one copy runs at a time, and logs go to `~/.jetspark/logs/jetspark.log`.

To build it (needs Python 3.10+ on the build machine only):

```
build.bat
```

This creates a clean `.venv-build` environment, bundles everything with PyInstaller into `dist\Jet Spark\`, and zips it as `dist\JetSpark-windows.zip`. Set `JETSPARK_DEBUG=1` to enable developer tools (F12) in the window.

## Updates

The desktop app checks GitHub for a new release a few seconds after it starts, and every 6 hours while it's open. When one is out, a bar under the toolbar offers **Update now**, which downloads the release, restarts Jet Spark, and keeps your open consoles and unsaved files. **What's new** shows the release notes, and **Skip this version** stops offering that one. Click the version number at the top right to check now. A copy run from source links to the release page instead of installing it. To turn update checks off, set `JETSPARK_NO_UPDATE_CHECK=1`.

If the update fails, the previous version is put back. Details are in `~/.jetspark/logs/jetspark.log`.

## Releasing

1. Change `VERSION` in `updater.py` (for example `1.1.0`) and commit it.
2. Tag and push: `git tag v1.1.0 && git push origin main v1.1.0`

GitHub Actions (`.github/workflows/release.yml`) builds the app on Windows and publishes `JetSpark-windows.zip` as the `v1.1.0` release. The tag must match `VERSION`.

## Run from source

```
pip install -r requirements.txt
python desktop.py        # in its own window
python app.py            # or in your browser (run.bat), at http://127.0.0.1:8765
```

On first launch it creates a **Demo (SQLite)** data source so you can try it out right away.

## Features

| Area | What you get |
|---|---|
| **Data sources** | PostgreSQL, MySQL/MariaDB, SQLite, SQL Server, and anything else with a SQLAlchemy URL (Oracle, Snowflake, DuckDB…). Test connection, colors, duplicate, edit, delete. |
| **SSH tunnels & jump hosts** | On the data source's **SSH / Jump hosts** tab, set an SSH server and any number of jump hosts, connected in order (like DBeaver). Hosts can be `~/.ssh/config` aliases; blank users, ports and keys come from that config, including `Include` files. Each hop logs in with the SSH agent, a key file, or a password. The tunnel uses your OpenSSH client (`ssh.exe`), so the agent, host certificates (`@cert-authority`), `HostKeyAlias` and extra known_hosts files work just as in your terminal. A built-in client (paramiko) handles saved passwords and key passphrases. Tunnels reconnect automatically after drops. Advanced options: a different database host as seen from the SSH server, a fixed local port, and skipping host key checks. |
| **Import from DBeaver** | **⇩** in the Database Explorer (or **Workspace ⋯**) asks for a DBeaver project export (**.dbp**, made in DBeaver with *File ▸ Export ▸ DBeaver ▸ Project*) and lists its connections, grouped by project and folder. **Installed DBeaver** reads the projects of DBeaver on this PC instead. Search, tick individual connections or whole folders, then import into the current workspace. Imports bring over host/database, users and passwords (decrypted from DBeaver's `credentials-config.json`; untick to skip), SSH tunnels with jump hosts, folders, and prod/test colours. The .dbp is read in memory and never saved. Importing again updates connections that were imported before instead of duplicating them. DBeaver master passwords aren't supported. |
| **Folders** | Data sources can be grouped into folders (`Clients/Acme`) in the explorer. Set the folder in the data source dialog, or keep DBeaver's when importing. The explorer filter searches inside folders. |
| **Database Explorer** | Lazy-loading tree: data sources → databases → schemas → tables/views/materialized views/sequences → columns, keys, foreign keys, indexes. Filter box, right-click menus, and double-click (or F4) to open a table's data. Double-clicking a foreign key opens the table it points to. |
| **Databases** | PostgreSQL and SQL Server data sources list every database on the server that you can connect to, like DBeaver. The data source's own database is marked *default* and opens automatically; any other connects when you expand it, sharing the data source's SSH tunnel. Consoles have a **Database** picker (saved with the console), and **New console** on a database or schema opens one there. MySQL lists its databases as schemas. |
| **Connections** | Nothing connects when the app starts: reopened consoles wait until you run a query, open their schema list, or expand their data source. A dot beside each data source (and beside a console's data source) shows whether it's connected: green when connected, a grey ring when not. **Disconnect** is in the data source's right-click menu. |
| **SQL consoles** | Syntax highlighting for each dialect, schema-aware autocomplete (tables, columns, aliases), **Ctrl+Enter** runs the statement at the cursor or the selection, **Ctrl+Shift+Enter** runs everything, **Ctrl+Alt+L** formats, **Ctrl+/** toggles comments. Consoles are saved automatically with the workspace and reopen with the app. **Download** saves a copy of a script. |
| **Sessions** | Each console keeps its own connection, so temp tables, `SET`, and `BEGIN … COMMIT` work across runs. **Cancel** works on PostgreSQL and SQLite; **⟲** starts a fresh session. |
| **Transactions** | Each console has a commit mode. **Auto-commit** (the default) saves each statement as soon as it runs. **Manual commit** keeps changes in a transaction until you click **Commit** (which shows how many changes are pending) or **Roll back**; typed `COMMIT`/`ROLLBACK` work too. Closing the console, switching data source or workspace, reconnecting, or quitting asks you to commit or roll back first. The mode is saved with the console. |
| **Safe mode** | Running an `UPDATE` or `DELETE` without a `WHERE` clause asks for confirmation first, since it changes every row. |
| **Results** | One tab per result set plus an output log (timings, rows affected, errors). Sort by clicking headers, select cells or rows, copy as TSV, view long values, pretty-print JSON, and export CSV/JSON. |
| **Table editor** | Paged grid with WHERE/ORDER BY filters and server-side sorting. Edit cells inline (Enter/F2/double-click, Tab to move to the next cell), set NULL, add and delete rows, then **Submit** all changes in one transaction or **Revert**. Rows are matched by primary key. |
| **DDL** | Columns, keys and generated `CREATE` statements for tables and indexes, plus view definitions. |
| **History** | Every executed statement is saved per workspace and searchable; click one to reuse it. |
| **Workspaces** | Switch with the **Workspace** dropdown; create, rename or delete them with **⋯**. Each workspace has its own data sources, history, open tabs and files. **Copy to workspace…** on a data source copies it, password included. |
| **Files** | Each workspace has its own folder, and **＋** attaches any folder on your PC (its files stay where they are). Create, rename and delete files and folders from the tree. A file opens as a console tied to that file: **Ctrl+S** saves, **Ctrl+Shift+S** is Save as, `*` marks unsaved changes, and each file remembers its data source and schema. Unsaved changes are kept as drafts across restarts. If the file changes on disk, you're asked whether to overwrite it or reload it. Line endings and BOMs are preserved. |

## Notes

* Everything lives in `~/.jetspark/` (set `JETSPARK_HOME` to change this). Each workspace is a folder in `~/.jetspark/workspaces/<name>/` containing `connections.json`, `history.json`, `state.json` and `files/`. Saved passwords, SSH passwords and key passphrases, and custom connection URLs are **encrypted** in `connections.json`, and the server never sends them to the browser. On Windows they're encrypted with DPAPI, so only your Windows account on this PC can decrypt them. If you copy `~/.jetspark` to another PC or Windows user, the data sources come across but you'll need to re-enter their passwords. On macOS and Linux they're encrypted with a key kept in `~/.jetspark/secret.key`. Passwords saved in plain text by older versions are encrypted when the app starts.
* On first start, an older `~/.jet_spark/` folder is moved to `~/.jetspark/`, and its data sources and history become the **Default** workspace.
* The server only listens on `127.0.0.1`. It rejects requests addressed to another Host name and API calls without its custom header, so other websites can't drive it.
* Other settings: `JETSPARK_PORT` (default 8765), `JETSPARK_NO_BROWSER=1` and `JETSPARK_NO_UPDATE_CHECK=1`. The older `JET_SPARK_*` names still work.
* Deleting a workspace deletes its own folder, including its files. Attached folders are never deleted, and only empty folders can be deleted from the Files tree.
* Tables without a primary key are read-only in the grid, except for adding rows.

## License

MIT. See [LICENSE](LICENSE).
