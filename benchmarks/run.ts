import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { BM25Indexer, type IndexableToolInput } from "../src/indexer.js";
import { SIEVE_META_TOOLS } from "../src/proxy.js";
import { estimateCatalogTokens, estimateJsonTokens } from "../src/telemetry.js";

interface BenchmarkQuery {
  intent: string;
  expectedTool: string;
}

interface PropertySpec {
  type: "string" | "integer" | "boolean" | "array" | "object";
  description: string;
  enum?: string[];
  default?: unknown;
}

function makeTool(
  serverName: string,
  name: string,
  description: string,
  props: Record<string, PropertySpec>,
  required: string[] = [],
): IndexableToolInput {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [key, spec] of Object.entries(props)) {
    const schemaProp: Record<string, unknown> = {
      type: spec.type,
      description: spec.description,
    };
    if (spec.type === "array") {
      schemaProp.items = { type: "string" };
    }
    if (spec.enum) {
      schemaProp.enum = spec.enum;
    }
    if (spec.default !== undefined) {
      schemaProp.default = spec.default;
    }
    properties[key] = schemaProp;
  }

  return {
    serverName,
    name,
    rawName: name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

/**
 * Generates a realistic 120-tool catalog across 8 simulated MCP servers (15 tools each).
 */
export function buildMockCatalog(): IndexableToolInput[] {
  const tools: IndexableToolInput[] = [
    // 1. GitHub (15)
    makeTool(
      "github",
      "create_pull_request",
      "Create a new pull request in a GitHub repository from a head branch into a base branch.",
      {
        owner: { type: "string", description: "Repository owner or organization slug." },
        repo: { type: "string", description: "Repository name." },
        title: { type: "string", description: "Pull request title." },
        body: { type: "string", description: "Markdown description and summary of changes." },
        head: { type: "string", description: "Source branch containing the commits." },
        base: { type: "string", description: "Target branch to merge into.", default: "main" },
        draft: { type: "boolean", description: "Whether to open the PR as a draft.", default: false },
      },
      ["owner", "repo", "title", "head", "base"],
    ),
    makeTool(
      "github",
      "merge_pull_request",
      "Merge an approved pull request using merge, squash, or rebase strategy.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        pull_number: { type: "integer", description: "Pull request number." },
        merge_method: { type: "string", description: "Merge strategy.", enum: ["merge", "squash", "rebase"] },
        commit_title: { type: "string", description: "Optional merge commit title." },
      },
      ["owner", "repo", "pull_number"],
    ),
    makeTool(
      "github",
      "list_pull_requests",
      "List pull requests in a repository filtered by state, base branch, or author.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        state: { type: "string", description: "PR state filter.", enum: ["open", "closed", "all"] },
        base: { type: "string", description: "Filter by base branch name." },
        per_page: { type: "integer", description: "Results per page.", default: 30 },
      },
      ["owner", "repo"],
    ),
    makeTool(
      "github",
      "get_pull_request_diff",
      "Retrieve the unified diff and changed file patches for a pull request.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        pull_number: { type: "integer", description: "Pull request number." },
      },
      ["owner", "repo", "pull_number"],
    ),
    makeTool(
      "github",
      "create_issue",
      "Open a new GitHub issue with labels and assignees in a repository.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        title: { type: "string", description: "Issue title." },
        body: { type: "string", description: "Detailed issue description." },
        labels: { type: "array", description: "Labels to attach to the issue." },
        assignees: { type: "array", description: "GitHub usernames to assign." },
      },
      ["owner", "repo", "title"],
    ),
    makeTool(
      "github",
      "update_issue",
      "Modify title, body, labels, or open/closed state of an existing GitHub issue.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        issue_number: { type: "integer", description: "Issue number." },
        state: { type: "string", description: "Updated state.", enum: ["open", "closed"] },
        labels: { type: "array", description: "Replacement labels." },
      },
      ["owner", "repo", "issue_number"],
    ),
    makeTool(
      "github",
      "list_repository_issues",
      "List issues in a GitHub repository by state, label, or milestone.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        state: { type: "string", description: "Issue state.", enum: ["open", "closed", "all"] },
        labels: { type: "string", description: "Comma-separated label names." },
      },
      ["owner", "repo"],
    ),
    makeTool(
      "github",
      "add_issue_comment",
      "Post a markdown comment on a GitHub issue or pull request conversation thread.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        issue_number: { type: "integer", description: "Issue or PR number." },
        body: { type: "string", description: "Markdown comment body." },
      },
      ["owner", "repo", "issue_number", "body"],
    ),
    makeTool(
      "github",
      "create_branch",
      "Create a new git branch reference from a source branch or commit SHA.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        branch: { type: "string", description: "New branch name." },
        from_branch: { type: "string", description: "Source branch name.", default: "main" },
      },
      ["owner", "repo", "branch"],
    ),
    makeTool(
      "github",
      "get_file_contents",
      "Fetch decoded file or directory contents from a GitHub repository at a git ref.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        path: { type: "string", description: "Path inside the repository." },
        ref: { type: "string", description: "Branch, tag, or commit SHA." },
      },
      ["owner", "repo", "path"],
    ),
    makeTool(
      "github",
      "push_files",
      "Commit and push multiple file updates to a GitHub branch in a single commit.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        branch: { type: "string", description: "Target branch name." },
        message: { type: "string", description: "Commit message." },
        files: { type: "array", description: "List of path/content pairs to commit." },
      },
      ["owner", "repo", "branch", "message", "files"],
    ),
    makeTool(
      "github",
      "search_code",
      "Search source code across GitHub repositories using GitHub code search qualifiers.",
      {
        q: { type: "string", description: "Code search query with qualifiers." },
        per_page: { type: "integer", description: "Maximum results per page.", default: 20 },
      },
      ["q"],
    ),
    makeTool(
      "github",
      "list_workflow_runs",
      "List recent GitHub Actions CI workflow runs and statuses for a repository.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        branch: { type: "string", description: "Filter runs by branch." },
        status: { type: "string", description: "Workflow run status.", enum: ["queued", "in_progress", "completed"] },
      },
      ["owner", "repo"],
    ),
    makeTool(
      "github",
      "rerun_workflow_job",
      "Re-run a failed GitHub Actions workflow run or specific job.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        run_id: { type: "integer", description: "Workflow run identifier." },
        failed_only: { type: "boolean", description: "Only retry failed jobs.", default: true },
      },
      ["owner", "repo", "run_id"],
    ),
    makeTool(
      "github",
      "create_release",
      "Publish a tagged GitHub release with release notes and optional prerelease flag.",
      {
        owner: { type: "string", description: "Repository owner." },
        repo: { type: "string", description: "Repository name." },
        tag_name: { type: "string", description: "Git tag version string." },
        name: { type: "string", description: "Release title." },
        body: { type: "string", description: "Release changelog notes." },
        prerelease: { type: "boolean", description: "Mark as prerelease.", default: false },
      },
      ["owner", "repo", "tag_name"],
    ),

    // 2. PostgreSQL (15)
    makeTool(
      "postgres",
      "execute_sql_query",
      "Run a parameterized SQL query against the connected PostgreSQL database and return rows.",
      {
        sql: { type: "string", description: "SQL statement to execute." },
        params: { type: "array", description: "Positional bind parameters ($1, $2, ...)." },
        read_only: { type: "boolean", description: "Enforce read-only transaction.", default: true },
      },
      ["sql"],
    ),
    makeTool(
      "postgres",
      "explain_query_plan",
      "Run EXPLAIN ANALYZE on a PostgreSQL query to inspect execution cost and index usage.",
      {
        sql: { type: "string", description: "SQL query to analyze." },
        analyze: { type: "boolean", description: "Execute query for actual timing.", default: false },
        buffers: { type: "boolean", description: "Include shared buffer statistics.", default: true },
      },
      ["sql"],
    ),
    makeTool(
      "postgres",
      "list_database_tables",
      "List all base tables and views in a PostgreSQL schema with estimated sizes.",
      {
        schema: { type: "string", description: "Target schema name.", default: "public" },
        include_views: { type: "boolean", description: "Include views in output.", default: false },
      },
    ),
    makeTool(
      "postgres",
      "describe_table_schema",
      "Inspect column names, data types, nullability, and defaults for a PostgreSQL table.",
      {
        table: { type: "string", description: "Table name." },
        schema: { type: "string", description: "Schema name.", default: "public" },
      },
      ["table"],
    ),
    makeTool(
      "postgres",
      "list_table_indexes",
      "List B-tree, GIN, and unique indexes defined on a PostgreSQL table.",
      {
        table: { type: "string", description: "Table name." },
        schema: { type: "string", description: "Schema name.", default: "public" },
      },
      ["table"],
    ),
    makeTool(
      "postgres",
      "get_table_row_count",
      "Compute exact or estimated row count for a PostgreSQL table.",
      {
        table: { type: "string", description: "Table name." },
        schema: { type: "string", description: "Schema name.", default: "public" },
        exact: { type: "boolean", description: "Use COUNT(*) instead of pg_class estimate.", default: false },
      },
      ["table"],
    ),
    makeTool(
      "postgres",
      "inspect_active_connections",
      "Query pg_stat_activity to list active client sessions, locks, and running queries.",
      {
        state: { type: "string", description: "Filter by state.", enum: ["active", "idle", "idle in transaction", "all"] },
        min_duration_ms: { type: "integer", description: "Only show queries older than milliseconds." },
      },
    ),
    makeTool(
      "postgres",
      "kill_backend_session",
      "Cancel or terminate a stuck PostgreSQL backend process by PID.",
      {
        pid: { type: "integer", description: "PostgreSQL backend process ID." },
        force_terminate: { type: "boolean", description: "Use pg_terminate_backend instead of cancel.", default: false },
      },
      ["pid"],
    ),
    makeTool(
      "postgres",
      "create_database_migration",
      "Generate and validate a timestamped SQL migration file from DDL statements.",
      {
        name: { type: "string", description: "Migration slug name." },
        up_sql: { type: "string", description: "Forward DDL migration SQL." },
        down_sql: { type: "string", description: "Rollback SQL." },
      },
      ["name", "up_sql"],
    ),
    makeTool(
      "postgres",
      "analyze_table_vacuum",
      "Check dead tuples, autovacuum history, and bloat statistics for a table.",
      {
        table: { type: "string", description: "Table name." },
        schema: { type: "string", description: "Schema name.", default: "public" },
      },
      ["table"],
    ),
    makeTool(
      "postgres",
      "list_foreign_keys",
      "Return inbound and outbound foreign key constraints referencing a PostgreSQL table.",
      {
        table: { type: "string", description: "Table name." },
        schema: { type: "string", description: "Schema name.", default: "public" },
      },
      ["table"],
    ),
    makeTool(
      "postgres",
      "export_query_csv",
      "Execute a read-only SQL query and export rows formatted as CSV.",
      {
        sql: { type: "string", description: "SELECT query to export." },
        include_header: { type: "boolean", description: "Include column header line.", default: true },
        limit: { type: "integer", description: "Maximum row cap.", default: 1000 },
      },
      ["sql"],
    ),
    makeTool(
      "postgres",
      "check_replication_lag",
      "Inspect PostgreSQL streaming replication slots, WAL lag bytes, and replay delay.",
      {
        slot_name: { type: "string", description: "Optional replication slot filter." },
      },
    ),
    makeTool(
      "postgres",
      "get_slow_query_stats",
      "Fetch top slowest queries aggregated from pg_stat_statements by total execution time.",
      {
        limit: { type: "integer", description: "Number of slow queries to return.", default: 10 },
        order_by: { type: "string", description: "Sort metric.", enum: ["total_exec_time", "mean_exec_time", "calls"] },
      },
    ),
    makeTool(
      "postgres",
      "list_schemas",
      "List all namespaces/schemas in the current PostgreSQL database and their owners.",
      {
        include_system: { type: "boolean", description: "Include pg_* and information_schema.", default: false },
      },
    ),

    // 3. Docker (15)
    makeTool(
      "docker",
      "list_running_containers",
      "List running or stopped Docker containers with image, ports, status, and uptime.",
      {
        all: { type: "boolean", description: "Include stopped containers.", default: false },
        filter_name: { type: "string", description: "Substring filter on container name." },
      },
    ),
    makeTool(
      "docker",
      "inspect_container_stats",
      "Fetch live CPU percentage, memory usage, network I/O, and block I/O metrics for a container.",
      {
        container_id: { type: "string", description: "Container ID or name." },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "get_container_logs",
      "Retrieve stdout and stderr logs from a Docker container with optional tail and timestamps.",
      {
        container_id: { type: "string", description: "Container ID or name." },
        tail: { type: "integer", description: "Number of trailing log lines.", default: 200 },
        since: { type: "string", description: "ISO timestamp or relative duration (e.g. 15m)." },
        timestamps: { type: "boolean", description: "Prefix lines with RFC3339 timestamps.", default: true },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "exec_container_command",
      "Run a non-interactive command inside a running Docker container.",
      {
        container_id: { type: "string", description: "Container ID or name." },
        command: { type: "array", description: "Argv command tokens to execute." },
        workdir: { type: "string", description: "Working directory inside container." },
      },
      ["container_id", "command"],
    ),
    makeTool(
      "docker",
      "start_container",
      "Start a stopped Docker container by ID or name.",
      {
        container_id: { type: "string", description: "Container ID or name." },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "stop_container",
      "Gracefully stop a running Docker container with an optional timeout.",
      {
        container_id: { type: "string", description: "Container ID or name." },
        timeout_seconds: { type: "integer", description: "Seconds before SIGKILL.", default: 10 },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "restart_container",
      "Restart a Docker container and wait for healthy state.",
      {
        container_id: { type: "string", description: "Container ID or name." },
        timeout_seconds: { type: "integer", description: "Grace period before kill.", default: 10 },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "remove_container",
      "Remove a Docker container and optionally its anonymous volumes.",
      {
        container_id: { type: "string", description: "Container ID or name." },
        force: { type: "boolean", description: "Force remove running container.", default: false },
        volumes: { type: "boolean", description: "Remove associated anonymous volumes.", default: false },
      },
      ["container_id"],
    ),
    makeTool(
      "docker",
      "build_docker_image",
      "Build a container image from a Dockerfile and build context directory.",
      {
        context_path: { type: "string", description: "Build context directory path." },
        dockerfile: { type: "string", description: "Relative Dockerfile path.", default: "Dockerfile" },
        tag: { type: "string", description: "Image name and tag (e.g. app:latest)." },
        no_cache: { type: "boolean", description: "Disable layer cache.", default: false },
      },
      ["context_path", "tag"],
    ),
    makeTool(
      "docker",
      "list_local_images",
      "List Docker images stored locally with tags, sizes, and digests.",
      {
        dangling_only: { type: "boolean", description: "Only list untagged images.", default: false },
      },
    ),
    makeTool(
      "docker",
      "pull_registry_image",
      "Pull a container image tag from Docker Hub or a configured OCI registry.",
      {
        image: { type: "string", description: "Image reference with tag." },
        platform: { type: "string", description: "Target OS/arch platform (e.g. linux/amd64)." },
      },
      ["image"],
    ),
    makeTool(
      "docker",
      "prune_unused_volumes",
      "Delete dangling Docker volumes not attached to any container to reclaim disk space.",
      {
        all: { type: "boolean", description: "Prune all unused named and anonymous volumes.", default: false },
      },
    ),
    makeTool(
      "docker",
      "list_docker_networks",
      "List Docker bridge and overlay networks and their connected container endpoints.",
      {
        driver: { type: "string", description: "Filter by network driver." },
      },
    ),
    makeTool(
      "docker",
      "compose_up_stack",
      "Start multi-container services defined in a docker-compose.yml file.",
      {
        compose_file: { type: "string", description: "Path to compose YAML file." },
        services: { type: "array", description: "Optional subset of service names." },
        detach: { type: "boolean", description: "Run services in background.", default: true },
      },
      ["compose_file"],
    ),
    makeTool(
      "docker",
      "compose_down_stack",
      "Stop and remove containers and networks created by a Docker Compose stack.",
      {
        compose_file: { type: "string", description: "Path to compose YAML file." },
        remove_volumes: { type: "boolean", description: "Also remove named volumes.", default: false },
      },
      ["compose_file"],
    ),

    // 4. Filesystem (15)
    makeTool(
      "filesystem",
      "read_file_text",
      "Read UTF-8 text contents of a local file with optional start and end line numbers.",
      {
        path: { type: "string", description: "Absolute or workspace-relative file path." },
        start_line: { type: "integer", description: "1-based start line." },
        end_line: { type: "integer", description: "1-based inclusive end line." },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "write_file_content",
      "Create or overwrite a local file with UTF-8 text content.",
      {
        path: { type: "string", description: "Target file path." },
        content: { type: "string", description: "Text content to write." },
        create_parents: { type: "boolean", description: "Create missing parent directories.", default: true },
      },
      ["path", "content"],
    ),
    makeTool(
      "filesystem",
      "edit_file_block",
      "Replace an exact target text block inside an existing file.",
      {
        path: { type: "string", description: "File path to modify." },
        target: { type: "string", description: "Exact existing text to replace." },
        replacement: { type: "string", description: "Replacement text." },
      },
      ["path", "target", "replacement"],
    ),
    makeTool(
      "filesystem",
      "delete_file_path",
      "Delete a file or directory from the local filesystem.",
      {
        path: { type: "string", description: "Path to delete." },
        recursive: { type: "boolean", description: "Recursively delete directories.", default: false },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "list_directory_tree",
      "List files and subdirectories in a directory up to a configurable depth.",
      {
        path: { type: "string", description: "Directory path." },
        max_depth: { type: "integer", description: "Maximum recursion depth.", default: 2 },
        include_hidden: { type: "boolean", description: "Include dotfiles.", default: false },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "create_directory",
      "Create a directory and any missing parent folders.",
      {
        path: { type: "string", description: "Directory path to create." },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "move_or_rename_path",
      "Move or rename a file or directory on disk.",
      {
        source: { type: "string", description: "Existing source path." },
        destination: { type: "string", description: "Target destination path." },
        overwrite: { type: "boolean", description: "Overwrite destination if present.", default: false },
      },
      ["source", "destination"],
    ),
    makeTool(
      "filesystem",
      "search_files_glob",
      "Find file paths matching a glob pattern (e.g. src/**/*.ts) inside a directory.",
      {
        root: { type: "string", description: "Search root directory." },
        pattern: { type: "string", description: "Glob pattern to match." },
        exclude: { type: "array", description: "Glob patterns to ignore." },
      },
      ["root", "pattern"],
    ),
    makeTool(
      "filesystem",
      "grep_file_contents",
      "Search files in a directory using a regular expression pattern and return matching lines.",
      {
        root: { type: "string", description: "Root directory or file." },
        pattern: { type: "string", description: "Regex search pattern." },
        case_sensitive: { type: "boolean", description: "Case-sensitive match.", default: true },
        max_results: { type: "integer", description: "Cap returned matches.", default: 100 },
      },
      ["root", "pattern"],
    ),
    makeTool(
      "filesystem",
      "get_file_metadata",
      "Retrieve file size, permissions, modified timestamp, and type (file/dir/symlink).",
      {
        path: { type: "string", description: "Target filesystem path." },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "watch_directory_changes",
      "Collect recent file modification events in a directory over a short window.",
      {
        path: { type: "string", description: "Directory to watch." },
        duration_ms: { type: "integer", description: "Observation duration in ms.", default: 2000 },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "compute_file_checksum",
      "Calculate SHA-256 or MD5 cryptographic hash digest for a file.",
      {
        path: { type: "string", description: "File path to hash." },
        algorithm: { type: "string", description: "Hash algorithm.", enum: ["sha256", "sha512", "md5"] },
      },
      ["path"],
    ),
    makeTool(
      "filesystem",
      "archive_directory_tar",
      "Compress a directory into a .tar.gz archive file.",
      {
        source_dir: { type: "string", description: "Directory to compress." },
        output_file: { type: "string", description: "Destination .tar.gz path." },
      },
      ["source_dir", "output_file"],
    ),
    makeTool(
      "filesystem",
      "extract_archive_zip",
      "Extract a .zip archive into a target destination directory.",
      {
        archive_path: { type: "string", description: "Path to .zip file." },
        output_dir: { type: "string", description: "Destination directory." },
      },
      ["archive_path", "output_dir"],
    ),
    makeTool(
      "filesystem",
      "read_tail_lines",
      "Read the last N lines of a large log or output file without loading the entire file.",
      {
        path: { type: "string", description: "Log file path." },
        lines: { type: "integer", description: "Number of trailing lines.", default: 100 },
      },
      ["path"],
    ),

    // 5. Slack (15)
    makeTool(
      "slack",
      "post_channel_message",
      "Send a formatted text or Block Kit message to a public or private Slack channel.",
      {
        channel: { type: "string", description: "Slack channel ID or name." },
        text: { type: "string", description: "Message text." },
        unfurl_links: { type: "boolean", description: "Expand link previews.", default: false },
      },
      ["channel", "text"],
    ),
    makeTool(
      "slack",
      "reply_thread_message",
      "Post a reply inside an existing Slack message thread using thread_ts.",
      {
        channel: { type: "string", description: "Slack channel ID." },
        thread_ts: { type: "string", description: "Parent message timestamp." },
        text: { type: "string", description: "Reply text." },
        broadcast: { type: "boolean", description: "Also post to main channel.", default: false },
      },
      ["channel", "thread_ts", "text"],
    ),
    makeTool(
      "slack",
      "list_slack_channels",
      "List Slack workspace channels with topics, member counts, and archive status.",
      {
        types: { type: "string", description: "Comma-separated channel types (public_channel,private_channel)." },
        exclude_archived: { type: "boolean", description: "Omit archived channels.", default: true },
      },
    ),
    makeTool(
      "slack",
      "get_channel_history",
      "Read recent messages from a Slack channel chronologically.",
      {
        channel: { type: "string", description: "Slack channel ID." },
        limit: { type: "integer", description: "Number of messages.", default: 25 },
        oldest: { type: "string", description: "Earliest Unix timestamp." },
      },
      ["channel"],
    ),
    makeTool(
      "slack",
      "search_slack_messages",
      "Search Slack workspace messages across channels by keyword, author, or date.",
      {
        query: { type: "string", description: "Search query string." },
        count: { type: "integer", description: "Maximum matches.", default: 20 },
      },
      ["query"],
    ),
    makeTool(
      "slack",
      "add_message_reaction",
      "Add an emoji reaction to a specific Slack message.",
      {
        channel: { type: "string", description: "Channel ID." },
        timestamp: { type: "string", description: "Message timestamp." },
        name: { type: "string", description: "Emoji name without colons (e.g. thumbsup)." },
      },
      ["channel", "timestamp", "name"],
    ),
    makeTool(
      "slack",
      "upload_slack_file",
      "Upload a code snippet or file attachment to one or more Slack channels.",
      {
        channels: { type: "array", description: "Target channel IDs." },
        filename: { type: "string", description: "Filename to display." },
        content: { type: "string", description: "Text content or file payload." },
        initial_comment: { type: "string", description: "Optional caption message." },
      },
      ["channels", "filename", "content"],
    ),
    makeTool(
      "slack",
      "send_direct_message",
      "Send a direct message (DM) to a Slack user by user ID.",
      {
        user_id: { type: "string", description: "Recipient Slack user ID." },
        text: { type: "string", description: "Direct message text." },
      },
      ["user_id", "text"],
    ),
    makeTool(
      "slack",
      "set_channel_topic",
      "Update the header topic of a Slack channel.",
      {
        channel: { type: "string", description: "Channel ID." },
        topic: { type: "string", description: "New channel topic string." },
      },
      ["channel", "topic"],
    ),
    makeTool(
      "slack",
      "invite_user_to_channel",
      "Add one or more workspace users to a Slack channel.",
      {
        channel: { type: "string", description: "Channel ID." },
        users: { type: "array", description: "User IDs to invite." },
      },
      ["channel", "users"],
    ),
    makeTool(
      "slack",
      "list_workspace_users",
      "List members of the Slack workspace with display names, roles, and emails.",
      {
        include_bots: { type: "boolean", description: "Include bot accounts.", default: false },
      },
    ),
    makeTool(
      "slack",
      "get_user_presence",
      "Check whether a Slack user is currently active or away.",
      {
        user_id: { type: "string", description: "Slack user ID." },
      },
      ["user_id"],
    ),
    makeTool(
      "slack",
      "schedule_channel_message",
      "Schedule a Slack message to be delivered at a future Unix timestamp.",
      {
        channel: { type: "string", description: "Channel ID." },
        text: { type: "string", description: "Message text." },
        post_at: { type: "integer", description: "Unix epoch timestamp in seconds." },
      },
      ["channel", "text", "post_at"],
    ),
    makeTool(
      "slack",
      "pin_channel_message",
      "Pin an important message to a Slack channel.",
      {
        channel: { type: "string", description: "Channel ID." },
        timestamp: { type: "string", description: "Message timestamp." },
      },
      ["channel", "timestamp"],
    ),
    makeTool(
      "slack",
      "create_slack_channel",
      "Create a new public or private Slack channel.",
      {
        name: { type: "string", description: "Channel slug name." },
        is_private: { type: "boolean", description: "Create as private channel.", default: false },
      },
      ["name"],
    ),

    // 6. Jira (15)
    makeTool(
      "jira",
      "create_jira_issue",
      "Create a new Jira ticket (Bug, Task, or Story) in a project with priority and labels.",
      {
        project_key: { type: "string", description: "Jira project key (e.g. ENG)." },
        issue_type: { type: "string", description: "Issue type.", enum: ["Bug", "Task", "Story", "Epic"] },
        summary: { type: "string", description: "Ticket summary title." },
        description: { type: "string", description: "Detailed ticket description." },
        priority: { type: "string", description: "Priority level.", enum: ["Highest", "High", "Medium", "Low"] },
        labels: { type: "array", description: "Issue labels." },
      },
      ["project_key", "issue_type", "summary"],
    ),
    makeTool(
      "jira",
      "update_jira_issue",
      "Edit fields such as summary, description, priority, or story points on a Jira issue.",
      {
        issue_key: { type: "string", description: "Jira issue key (e.g. ENG-142)." },
        summary: { type: "string", description: "Updated summary." },
        description: { type: "string", description: "Updated description." },
        story_points: { type: "integer", description: "Story point estimate." },
      },
      ["issue_key"],
    ),
    makeTool(
      "jira",
      "transition_issue_status",
      "Move a Jira ticket to a workflow status such as In Progress, In Review, or Done.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
        status_name: { type: "string", description: "Target workflow transition name." },
        comment: { type: "string", description: "Optional transition comment." },
      },
      ["issue_key", "status_name"],
    ),
    makeTool(
      "jira",
      "assign_jira_ticket",
      "Assign a Jira ticket to a team member by account ID or email.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
        assignee: { type: "string", description: "User account ID or email." },
      },
      ["issue_key", "assignee"],
    ),
    makeTool(
      "jira",
      "search_issues_jql",
      "Search Jira tickets using JQL (Jira Query Language) expressions.",
      {
        jql: { type: "string", description: "JQL filter query." },
        max_results: { type: "integer", description: "Maximum issues to return.", default: 25 },
      },
      ["jql"],
    ),
    makeTool(
      "jira",
      "get_sprint_board",
      "Fetch columns and issues currently on an agile Jira sprint board.",
      {
        board_id: { type: "integer", description: "Agile board ID." },
      },
      ["board_id"],
    ),
    makeTool(
      "jira",
      "list_active_sprints",
      "List active and upcoming sprints for a Jira Scrum board.",
      {
        board_id: { type: "integer", description: "Agile board ID." },
        state: { type: "string", description: "Sprint state filter.", enum: ["active", "future", "closed"] },
      },
      ["board_id"],
    ),
    makeTool(
      "jira",
      "add_ticket_comment",
      "Add a comment to a Jira issue.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
        body: { type: "string", description: "Comment text." },
      },
      ["issue_key", "body"],
    ),
    makeTool(
      "jira",
      "log_work_time",
      "Log spent engineering hours or worklog entry against a Jira ticket.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
        time_spent: { type: "string", description: "Duration string (e.g. 2h 30m)." },
        comment: { type: "string", description: "Worklog note." },
      },
      ["issue_key", "time_spent"],
    ),
    makeTool(
      "jira",
      "link_jira_issues",
      "Create a dependency link (blocks, relates to, duplicates) between two Jira tickets.",
      {
        inward_issue: { type: "string", description: "Source issue key." },
        outward_issue: { type: "string", description: "Target issue key." },
        link_type: { type: "string", description: "Relationship type.", enum: ["Blocks", "Relates", "Duplicate"] },
      },
      ["inward_issue", "outward_issue", "link_type"],
    ),
    makeTool(
      "jira",
      "create_epic_story",
      "Create a story linked directly under an existing Jira Epic.",
      {
        project_key: { type: "string", description: "Project key." },
        epic_key: { type: "string", description: "Parent Epic key." },
        summary: { type: "string", description: "Story title." },
      },
      ["project_key", "epic_key", "summary"],
    ),
    makeTool(
      "jira",
      "list_project_components",
      "List components and component leads configured for a Jira project.",
      {
        project_key: { type: "string", description: "Project key." },
      },
      ["project_key"],
    ),
    makeTool(
      "jira",
      "get_issue_changelog",
      "Retrieve full status and field change history for a Jira ticket.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
      },
      ["issue_key"],
    ),
    makeTool(
      "jira",
      "attach_file_to_ticket",
      "Upload and attach a local log or screenshot file to a Jira issue.",
      {
        issue_key: { type: "string", description: "Jira issue key." },
        file_path: { type: "string", description: "Local file path." },
      },
      ["issue_key", "file_path"],
    ),
    makeTool(
      "jira",
      "move_issues_to_sprint",
      "Assign one or more Jira issues into a target sprint.",
      {
        sprint_id: { type: "integer", description: "Target sprint ID." },
        issue_keys: { type: "array", description: "List of Jira issue keys." },
      },
      ["sprint_id", "issue_keys"],
    ),

    // 7. AWS (15)
    makeTool(
      "aws",
      "upload_s3_object",
      "Upload a local file or buffer to an Amazon S3 bucket at the specified object key.",
      {
        bucket: { type: "string", description: "S3 bucket name." },
        key: { type: "string", description: "Destination S3 object key." },
        file_path: { type: "string", description: "Local file path to upload." },
        content_type: { type: "string", description: "MIME content type." },
        storage_class: { type: "string", description: "S3 storage tier.", enum: ["STANDARD", "STANDARD_IA", "GLACIER"] },
      },
      ["bucket", "key", "file_path"],
    ),
    makeTool(
      "aws",
      "download_s3_object",
      "Download an object from an Amazon S3 bucket to a local destination path.",
      {
        bucket: { type: "string", description: "S3 bucket name." },
        key: { type: "string", description: "S3 object key." },
        destination_path: { type: "string", description: "Local output path." },
      },
      ["bucket", "key", "destination_path"],
    ),
    makeTool(
      "aws",
      "list_s3_buckets",
      "List all Amazon S3 buckets and objects under a prefix.",
      {
        bucket: { type: "string", description: "Optional bucket to list keys inside." },
        prefix: { type: "string", description: "Key prefix filter." },
      },
    ),
    makeTool(
      "aws",
      "delete_s3_object",
      "Delete an object or version from an Amazon S3 bucket.",
      {
        bucket: { type: "string", description: "S3 bucket name." },
        key: { type: "string", description: "S3 object key." },
      },
      ["bucket", "key"],
    ),
    makeTool(
      "aws",
      "invoke_lambda_function",
      "Invoke an AWS Lambda function synchronously or asynchronously with a JSON event payload.",
      {
        function_name: { type: "string", description: "Lambda function name or ARN." },
        payload: { type: "object", description: "JSON event payload." },
        invocation_type: { type: "string", description: "Invocation mode.", enum: ["RequestResponse", "Event", "DryRun"] },
      },
      ["function_name"],
    ),
    makeTool(
      "aws",
      "get_lambda_logs",
      "Fetch recent CloudWatch log streams and error traces for an AWS Lambda function.",
      {
        function_name: { type: "string", description: "Lambda function name." },
        minutes: { type: "integer", description: "Lookback window in minutes.", default: 30 },
        filter_pattern: { type: "string", description: "CloudWatch filter pattern (e.g. ERROR)." },
      },
      ["function_name"],
    ),
    makeTool(
      "aws",
      "list_ec2_instances",
      "Describe AWS EC2 virtual machine instances filtered by state or tag.",
      {
        state: { type: "string", description: "Instance state.", enum: ["running", "stopped", "pending", "all"] },
        tag_filter: { type: "object", description: "Key-value tag filter." },
      },
    ),
    makeTool(
      "aws",
      "start_ec2_instance",
      "Start a stopped AWS EC2 instance by instance ID.",
      {
        instance_ids: { type: "array", description: "EC2 instance IDs." },
      },
      ["instance_ids"],
    ),
    makeTool(
      "aws",
      "stop_ec2_instance",
      "Stop a running AWS EC2 instance cleanly.",
      {
        instance_ids: { type: "array", description: "EC2 instance IDs." },
        hibernate: { type: "boolean", description: "Hibernate instead of standard stop.", default: false },
      },
      ["instance_ids"],
    ),
    makeTool(
      "aws",
      "describe_rds_clusters",
      "Inspect Amazon RDS database clusters, endpoints, engine versions, and health.",
      {
        cluster_identifier: { type: "string", description: "Optional RDS cluster ID." },
      },
    ),
    makeTool(
      "aws",
      "query_cloudwatch_metrics",
      "Retrieve time-series CPU, latency, or error metrics from AWS CloudWatch.",
      {
        namespace: { type: "string", description: "CloudWatch metric namespace (e.g. AWS/EC2)." },
        metric_name: { type: "string", description: "Metric name." },
        period_seconds: { type: "integer", description: "Aggregation period.", default: 60 },
        minutes: { type: "integer", description: "Lookback duration.", default: 60 },
      },
      ["namespace", "metric_name"],
    ),
    makeTool(
      "aws",
      "publish_sns_notification",
      "Publish an alert or event message to an Amazon SNS topic.",
      {
        topic_arn: { type: "string", description: "SNS topic ARN." },
        subject: { type: "string", description: "Message subject." },
        message: { type: "string", description: "Notification body." },
      },
      ["topic_arn", "message"],
    ),
    makeTool(
      "aws",
      "send_sqs_message",
      "Enqueue a JSON message onto an Amazon SQS queue.",
      {
        queue_url: { type: "string", description: "SQS queue URL." },
        message_body: { type: "string", description: "Message payload." },
        delay_seconds: { type: "integer", description: "Delivery delay.", default: 0 },
      },
      ["queue_url", "message_body"],
    ),
    makeTool(
      "aws",
      "get_secrets_manager_value",
      "Retrieve secret metadata or value from AWS Secrets Manager by secret ID.",
      {
        secret_id: { type: "string", description: "Secret name or ARN." },
        version_stage: { type: "string", description: "Version stage.", default: "AWSCURRENT" },
      },
      ["secret_id"],
    ),
    makeTool(
      "aws",
      "invalidate_cloudfront_cache",
      "Create an Amazon CloudFront CDN invalidation batch for specified URL paths.",
      {
        distribution_id: { type: "string", description: "CloudFront distribution ID." },
        paths: { type: "array", description: "URL paths to invalidate (e.g. /*)." },
      },
      ["distribution_id", "paths"],
    ),

    // 8. Browser (15)
    makeTool(
      "browser",
      "navigate_to_url",
      "Open a URL in the active headless browser tab and wait for network idle.",
      {
        url: { type: "string", description: "Target HTTP/HTTPS URL." },
        wait_until: { type: "string", description: "Load lifecycle event.", enum: ["load", "domcontentloaded", "networkidle"] },
      },
      ["url"],
    ),
    makeTool(
      "browser",
      "click_page_element",
      "Click a button, link, or interactive DOM element identified by CSS or text selector.",
      {
        selector: { type: "string", description: "CSS or Playwright selector." },
        double_click: { type: "boolean", description: "Perform double click.", default: false },
      },
      ["selector"],
    ),
    makeTool(
      "browser",
      "fill_form_input",
      "Clear and type text into an HTML input, textarea, or form field.",
      {
        selector: { type: "string", description: "Input element selector." },
        value: { type: "string", description: "Text value to type." },
      },
      ["selector", "value"],
    ),
    makeTool(
      "browser",
      "capture_page_screenshot",
      "Capture a PNG screenshot of the current browser viewport or full scrollable webpage.",
      {
        output_path: { type: "string", description: "Destination PNG file path." },
        full_page: { type: "boolean", description: "Capture full scrollable page.", default: false },
      },
      ["output_path"],
    ),
    makeTool(
      "browser",
      "evaluate_page_javascript",
      "Execute a JavaScript snippet in the browser page context and return the serialized result.",
      {
        expression: { type: "string", description: "JavaScript function or expression." },
      },
      ["expression"],
    ),
    makeTool(
      "browser",
      "wait_for_selector",
      "Wait until a DOM element appears or becomes visible on the webpage.",
      {
        selector: { type: "string", description: "Element selector to wait for." },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds.", default: 5000 },
      },
      ["selector"],
    ),
    makeTool(
      "browser",
      "get_page_dom_snapshot",
      "Extract accessibility tree or sanitized HTML snapshot of the current page.",
      {
        selector: { type: "string", description: "Optional subtree root selector." },
        include_html: { type: "boolean", description: "Return raw HTML instead of accessibility tree.", default: false },
      },
    ),
    makeTool(
      "browser",
      "select_dropdown_option",
      "Choose an option from an HTML <select> dropdown element by value or visible label.",
      {
        selector: { type: "string", description: "Select element selector." },
        value: { type: "string", description: "Option value or label." },
      },
      ["selector", "value"],
    ),
    makeTool(
      "browser",
      "scroll_page_viewport",
      "Scroll the browser window vertically or bring an element into view.",
      {
        delta_y: { type: "integer", description: "Vertical pixels to scroll." },
        selector: { type: "string", description: "Optional element to scroll into view." },
      },
    ),
    makeTool(
      "browser",
      "get_network_requests",
      "Inspect captured XHR/fetch HTTP requests, status codes, and response timings.",
      {
        url_filter: { type: "string", description: "Substring filter on request URL." },
        status_min: { type: "integer", description: "Minimum HTTP status code (e.g. 400)." },
      },
    ),
    makeTool(
      "browser",
      "get_console_errors",
      "Return JavaScript console errors and uncaught page exceptions recorded in the tab.",
      {
        include_warnings: { type: "boolean", description: "Include console.warn messages.", default: false },
      },
    ),
    makeTool(
      "browser",
      "press_keyboard_key",
      "Dispatch a keyboard key press or shortcut (e.g. Enter, Escape, Control+K).",
      {
        key: { type: "string", description: "Keyboard key or chord." },
      },
      ["key"],
    ),
    makeTool(
      "browser",
      "upload_input_file",
      "Attach a local file to a browser <input type='file'> control.",
      {
        selector: { type: "string", description: "File input selector." },
        file_path: { type: "string", description: "Local file path." },
      },
      ["selector", "file_path"],
    ),
    makeTool(
      "browser",
      "switch_browser_tab",
      "Switch focus to another open browser tab by index or title.",
      {
        tab_index: { type: "integer", description: "Zero-based tab index." },
      },
      ["tab_index"],
    ),
    makeTool(
      "browser",
      "export_page_pdf",
      "Render the current webpage to a formatted PDF document.",
      {
        output_path: { type: "string", description: "Output PDF file path." },
        format: { type: "string", description: "Paper size.", enum: ["A4", "Letter"] },
      },
      ["output_path"],
    ),
  ];

  return tools;
}

export const BENCHMARK_QUERIES: ReadonlyArray<BenchmarkQuery> = [
  { intent: "open a github pull request for my feature branch", expectedTool: "create_pull_request" },
  { intent: "check failed github actions workflow runs on main", expectedTool: "list_workflow_runs" },
  { intent: "read the unified diff patch of a pull request", expectedTool: "get_pull_request_diff" },
  { intent: "run explain analyze on a slow postgres sql query", expectedTool: "explain_query_plan" },
  { intent: "check postgres active connections and locked queries", expectedTool: "inspect_active_connections" },
  { intent: "show columns and data types of a postgres table", expectedTool: "describe_table_schema" },
  { intent: "inspect live cpu and memory stats of a docker container", expectedTool: "inspect_container_stats" },
  { intent: "tail stdout logs from a running container", expectedTool: "get_container_logs" },
  { intent: "build a docker image from dockerfile without cache", expectedTool: "build_docker_image" },
  { intent: "search source files with a regex pattern on disk", expectedTool: "grep_file_contents" },
  { intent: "read the last 100 lines of a local log file", expectedTool: "read_tail_lines" },
  { intent: "post a notification message to a slack channel", expectedTool: "post_channel_message" },
  { intent: "reply inside an existing slack thread", expectedTool: "reply_thread_message" },
  { intent: "create a high priority jira bug ticket", expectedTool: "create_jira_issue" },
  { intent: "move a jira ticket to done status", expectedTool: "transition_issue_status" },
  { intent: "upload a local build artifact file to an aws s3 bucket", expectedTool: "upload_s3_object" },
  { intent: "fetch cloudwatch error logs for a lambda function", expectedTool: "get_lambda_logs" },
  { intent: "invalidate cloudfront cdn cache paths", expectedTool: "invalidate_cloudfront_cache" },
  { intent: "take a full page png screenshot in the browser", expectedTool: "capture_page_screenshot" },
  { intent: "inspect failed xhr network requests and http status in browser", expectedTool: "get_network_requests" },
];

export interface BenchmarkReport {
  totalTools: number;
  serverCount: number;
  baselinePromptTokens: number;
  sieveMetaToolTokens: number;
  sieveActiveTurnTokens: number;
  tokenReductionPercent: number;
  upfrontReductionPercent: number;
  top5RecallPercent: number;
  recallHits: number;
  totalQueries: number;
  avgSearchLatencyMs: number;
  markdownTable: string;
}

export async function runBenchmark(silent = false): Promise<BenchmarkReport> {
  const catalog = buildMockCatalog();
  const serverCount = new Set(catalog.map((t) => t.serverName)).size;
  const indexer = new BM25Indexer(catalog);

  const baselinePromptTokens = estimateCatalogTokens(catalog);
  const sieveMetaToolTokens = estimateCatalogTokens(SIEVE_META_TOOLS);

  // Warmup JIT before timing
  for (const q of BENCHMARK_QUERIES) {
    indexer.search(q.intent, 5);
  }

  const iterationsPerQuery = 25;
  let recallHits = 0;
  let totalSearchTokens = 0;
  let totalSchemaTokens = 0;
  let totalLatencyMs = 0;

  for (const query of BENCHMARK_QUERIES) {
    const start = performance.now();
    let matches = indexer.search(query.intent, 5);
    for (let i = 1; i < iterationsPerQuery; i++) {
      matches = indexer.search(query.intent, 5);
    }
    const elapsed = (performance.now() - start) / iterationsPerQuery;
    totalLatencyMs += elapsed;

    const hit = matches.some((m) => m.name === query.expectedTool);
    if (hit) {
      recallHits += 1;
    }

    totalSearchTokens += estimateJsonTokens({
      query: query.intent,
      total_indexed_tools: catalog.length,
      matches,
    });

    const targetTool = indexer.getTool(query.expectedTool);
    totalSchemaTokens += estimateJsonTokens({
      schemas: targetTool
        ? [
            {
              name: targetTool.name,
              server: targetTool.serverName,
              description: targetTool.description,
              inputSchema: targetTool.inputSchema,
            },
          ]
        : [],
    });
  }

  const avgSearchTokens = Math.round(totalSearchTokens / BENCHMARK_QUERIES.length);
  const avgSchemaTokens = Math.round(totalSchemaTokens / BENCHMARK_QUERIES.length);
  const sieveActiveTurnTokens = sieveMetaToolTokens + avgSearchTokens + avgSchemaTokens;

  const tokenReductionPercent = Number(
    (((baselinePromptTokens - sieveActiveTurnTokens) / baselinePromptTokens) * 100).toFixed(2),
  );
  const upfrontReductionPercent = Number(
    (((baselinePromptTokens - sieveMetaToolTokens) / baselinePromptTokens) * 100).toFixed(2),
  );
  const top5RecallPercent = Number(
    ((recallHits / BENCHMARK_QUERIES.length) * 100).toFixed(1),
  );
  const avgSearchLatencyMs = Number((totalLatencyMs / BENCHMARK_QUERIES.length).toFixed(3));

  const markdownTable = [
    "| Total Tools | Baseline Prompt Tokens | `mcp-sieve` Prompt Tokens | Token Reduction % | Top-5 Recall % | Avg Search Latency (ms) |",
    "| ---: | ---: | ---: | ---: | ---: | ---: |",
    `| ${catalog.length} | ${baselinePromptTokens.toLocaleString("en-US")} | ${sieveActiveTurnTokens.toLocaleString("en-US")} | ${tokenReductionPercent}% | ${top5RecallPercent}% (${recallHits}/${BENCHMARK_QUERIES.length}) | ${avgSearchLatencyMs} ms |`,
  ].join("\n");

  if (!silent) {
    process.stdout.write(
      [
        `mcp-sieve Benchmark (${catalog.length} tools across ${serverCount} simulated MCP servers, ${BENCHMARK_QUERIES.length} intent queries)`,
        "",
        markdownTable,
        "",
        `Breakdown: ${sieveMetaToolTokens} upfront meta-tool tokens (${upfrontReductionPercent}% upfront reduction) + ~${avgSearchTokens} search result tokens + ~${avgSchemaTokens} lazy schema tokens per turn.`,
        "",
      ].join("\n"),
    );
  }

  return {
    totalTools: catalog.length,
    serverCount,
    baselinePromptTokens,
    sieveMetaToolTokens,
    sieveActiveTurnTokens,
    tokenReductionPercent,
    upfrontReductionPercent,
    top5RecallPercent,
    recallHits,
    totalQueries: BENCHMARK_QUERIES.length,
    avgSearchLatencyMs,
    markdownTable,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  runBenchmark().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Benchmark failed: ${message}\n`);
    process.exit(1);
  });
}
