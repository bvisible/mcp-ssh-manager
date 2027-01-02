#!/bin/bash
# Configuration management library for ssh-manager CLI

# Configuration paths
export SSH_MANAGER_HOME="${SSH_MANAGER_HOME:-$HOME/.ssh-manager}"
export SSH_MANAGER_CONFIG="$SSH_MANAGER_HOME/config.json"

# Which .env is read, as the engine decides it (envFileChoice in src/config-paths.js):
# 1. SSH_MANAGER_ENV env var (explicit override)
# 2. ~/.ssh-manager/.env (user config directory — preferred for global installs)
# 3. ~/.env (home directory)
# 4. <project-root>/.env (backward compat for local/dev installs)
#
# The .env of the current folder is none of them unless it is one of these files, or
# SSH_MANAGER_TRUST_PROJECT_ENV=1 says so: it then comes second, where it used to be.
# It belongs to whatever project the command is typed in, and a server it defines
# decides which machine `exec prod` reaches (GHSA-w7jp-2h5p-589r; the engine stopped
# reading it in 4.3.6). The variable is read from the environment, never from a file.
SSH_MANAGER_SKIPPED_ENV=""
if [ -z "$SSH_MANAGER_ENV" ]; then
    # Resolve project root from script location (works for local installs)
    if [ -n "$SCRIPT_DIR" ]; then
        _INSTALL_ENV="$(dirname "$SCRIPT_DIR")/.env"
    else
        if [ -L "$0" ]; then
            _REAL_PATH="$(readlink -f "$0" 2>/dev/null || readlink "$0")"
        else
            _REAL_PATH="$0"
        fi
        _REAL_DIR="$(cd "$(dirname "$_REAL_PATH")" && pwd)"
        _INSTALL_ENV="$(dirname "$(dirname "$_REAL_DIR")")/.env"
    fi

    _TRUST_PROJECT=""
    if [[ "$SSH_MANAGER_TRUST_PROJECT_ENV" =~ ^[[:space:]]*(1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn])[[:space:]]*$ ]]; then
        _TRUST_PROJECT=1
    fi
    for _PLACED_ENV in "$SSH_MANAGER_HOME/.env" "$HOME/.env" "$_INSTALL_ENV"; do
        # The same file, links followed.
        if [ "$PWD/.env" -ef "$_PLACED_ENV" ]; then _TRUST_PROJECT=1; fi
    done

    if [ -f "$SSH_MANAGER_HOME/.env" ]; then
        SSH_MANAGER_ENV="$SSH_MANAGER_HOME/.env"
    elif [ -n "$_TRUST_PROJECT" ] && [ -f "$PWD/.env" ]; then
        SSH_MANAGER_ENV="$PWD/.env"
    elif [ -f "$HOME/.env" ]; then
        SSH_MANAGER_ENV="$HOME/.env"
    elif [ -f "$_INSTALL_ENV" ]; then
        SSH_MANAGER_ENV="$_INSTALL_ENV"
    else
        # Default to user config directory (will be created on first server add)
        SSH_MANAGER_ENV="$SSH_MANAGER_HOME/.env"
    fi
    # Said only when it would have been read before, and only for a file that defines a
    # server: most projects have a .env of their own, with nothing for us in it.
    if [ -z "$_TRUST_PROJECT" ] && [ ! -f "$SSH_MANAGER_HOME/.env" ] && [ -f "$PWD/.env" ] \
        && grep -qE '^[[:space:]]*(export[[:space:]]+)?SSH_SERVER_[A-Za-z0-9_-]+_HOST[[:space:]]*=' "$PWD/.env" 2>/dev/null; then
        SSH_MANAGER_SKIPPED_ENV="$PWD/.env"
    fi
    unset _INSTALL_ENV _REAL_PATH _REAL_DIR _TRUST_PROJECT _PLACED_ENV
    export SSH_MANAGER_ENV
fi

# Say which .env was left unread, and how to have it read. On stderr: a script that
# reads the output of a command sees what it always saw.
project_env_notice() {
    if [ -z "$SSH_MANAGER_SKIPPED_ENV" ]; then return 0; fi
    print_warning "$SSH_MANAGER_SKIPPED_ENV was not read: the .env of a project is not trusted to name your servers. Move it to $SSH_MANAGER_HOME/.env, name it with SSH_MANAGER_ENV, or set SSH_MANAGER_TRUST_PROJECT_ENV=1 in your environment" >&2
}

export SSH_MANAGER_ALIASES="$SSH_MANAGER_HOME/aliases.json"

# Ensure config directory exists
init_config() {
    if [ ! -d "$SSH_MANAGER_HOME" ]; then
        mkdir -p "$SSH_MANAGER_HOME"
        print_info "Created config directory: $SSH_MANAGER_HOME"
    fi
    
    # Create default config if not exists
    if [ ! -f "$SSH_MANAGER_CONFIG" ]; then
        cat > "$SSH_MANAGER_CONFIG" <<EOF
{
  "default_editor": "${EDITOR:-nano}",
  "default_shell": "${SHELL:-/bin/bash}",
  "history_file": "$SSH_MANAGER_HOME/history",
  "log_level": "info",
  "color_output": true
}
EOF
        print_info "Created default config: $SSH_MANAGER_CONFIG"
    fi
}

# Load configuration value
get_config() {
    local key="$1"
    local default="$2"
    
    if [ -f "$SSH_MANAGER_CONFIG" ] && command -v jq >/dev/null 2>&1; then
        local value=$(jq -r ".$key // null" "$SSH_MANAGER_CONFIG" 2>/dev/null)
        if [ "$value" != "null" ]; then
            echo "$value"
        else
            echo "$default"
        fi
    else
        echo "$default"
    fi
}

# Set configuration value
set_config() {
    local key="$1"
    local value="$2"
    
    if command -v jq >/dev/null 2>&1; then
        local temp=$(mktemp)
        jq ".$key = \"$value\"" "$SSH_MANAGER_CONFIG" > "$temp" && mv "$temp" "$SSH_MANAGER_CONFIG"
        print_success "Updated config: $key = $value"
    else
        print_error "jq is required for config management"
        return 1
    fi
}

# Load servers from .env file
load_servers() {
    local servers=()
    
    if [ ! -f "$SSH_MANAGER_ENV" ]; then
        return 1
    fi
    
    # Parse .env file for server definitions
    while IFS= read -r line; do
        if [[ "$line" =~ ^SSH_SERVER_(.+)_HOST= ]]; then
            local server_name="${BASH_REMATCH[1]}"
            # Convert to lowercase
            server_name=$(echo "$server_name" | tr '[:upper:]' '[:lower:]')
            servers+=("$server_name")
        fi
    done < "$SSH_MANAGER_ENV"
    
    # Remove duplicates
    printf '%s\n' "${servers[@]}" | sort -u
}

# The settings of a server, as the engine reads them (src/config-loader.js; a test
# keeps the two lists in step). A server's lines are found by these names and never
# by the bare prefix: removing "prod" used to remove the lines of "prod_eu" too.
SERVER_ENV_FIELDS="HOST USER PASSWORD KEYPATH CERTPATH AGENT_PUBLIC_KEY_PATH PASSPHRASE PORT DEFAULT_DIR SUDO_PASSWORD DESCRIPTION GROUP PLATFORM PROXYJUMP PROXYCOMMAND FORWARD_AGENT ANNOUNCE_AGENT TRANSFER_ROOT MODE STRICT_READS ALLOW_PATTERNS DENY_PATTERNS AUDIT_LOG APPROVAL"

# Copy stdin to stdout without the lines of server $1 (upper case) whose setting is
# in $2 (space separated). With a file as $3, its lines take the place of the first
# line dropped, so a server keeps its place and every setting that is not rewritten.
# Compared as text, never as a pattern: a name cannot steer it.
rewrite_server_lines() {
    awk -v name="$1" -v fields="$2" -v block="${3:-}" '
        BEGIN {
            n = split(fields, f, " "); for (i = 1; i <= n; i++) drop[f[i]] = 1
            prefix = "SSH_SERVER_" name "_"; done = 0
        }
        {
            if (index($0, prefix) == 1) {
                eq = index($0, "=")
                if (eq > 0) {
                    field = substr($0, length(prefix) + 1, eq - length(prefix) - 1)
                    if (field in drop) {
                        if (block != "" && !done) { while ((getline line < block) > 0) print line; close(block); done = 1 }
                        next
                    }
                }
            }
            print
        }
        END { if (block != "" && !done) { print ""; while ((getline line < block) > 0) print line; close(block) } }'
}

# One KEY=value line, written so that the engine's dotenv reads the value back as it
# was. A plain value stays bare, as before; one that dotenv would misread (a "#"
# starts a comment anywhere in it, a leading quote or space is eaten) is quoted with
# the delimiter it does not contain: single quotes and backticks have no escapes.
# With a third argument the value is quoted even when plain (descriptions and
# patterns always were), with double quotes unless it holds one.
env_line() {
    local key="$1" value="$2" quote="${3:-}"
    case "$value" in
        *$'\n'*|*$'\r'*) print_error "The value of $key cannot hold a line break" >&2; return 1 ;;
    esac
    if [ -n "$quote" ] && [[ "$value" != *\"* ]]; then
        printf '%s="%s"\n' "$key" "$value"
    elif [[ "$value" != *"#"* ]] && [[ "$value" != [\'\"\`\ ]* ]] && [[ "$value" != *" " ]]; then
        printf '%s=%s\n' "$key" "$value"
    elif [[ "$value" != *\'* ]]; then
        printf "%s='%s'\n" "$key" "$value"
    elif [[ "$value" != *\"* ]]; then
        printf '%s="%s"\n' "$key" "$value"
    elif [[ "$value" != *'`'* ]]; then
        printf '%s=`%s`\n' "$key" "$value"
    else
        print_error "The value of $key holds all three quote characters (' \" \`) and has to be quoted: the .env format cannot carry it" >&2
        return 1
    fi
}

# Get server configuration
get_server_config() {
    local server="$1"
    local field="$2"
    local server_upper="$(echo "$server" | tr '[:lower:]' '[:upper:]')"

    if [ ! -f "$SSH_MANAGER_ENV" ]; then
        return 1
    fi

    local field_upper="$(echo "$field" | tr '[:lower:]' '[:upper:]')"
    local key="SSH_SERVER_${server_upper}_${field_upper}"

    # Read value using IFS to preserve all special characters including quotes
    local value=""
    while IFS="=" read -r k v; do
        if [[ "$k" == "$key" ]]; then
            value="$v"
            break
        fi
    done < <(grep "^${key}=" "$SSH_MANAGER_ENV" 2>/dev/null)

    # Return error if no value found
    if [ -z "$value" ]; then
        return 1
    fi

    # Only remove surrounding quotes if they exist (the three dotenv accepts),
    # preserve quotes within the value
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]] || [[ "$value" =~ ^\`(.*)\`$ ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
    else
        printf '%s' "$value"
    fi
}

# Add server to .env
#
# Trailing security-mode args (8-10) are optional and default to "" — when
# omitted they are not written, preserving exact pre-v3.5.0 output for existing
# wizard call sites.
add_server_to_env() {
    local name="$1"
    local host="$2"
    local user="$3"
    local auth_type="$4"
    local auth_value="$5"
    local port="${6:-22}"
    local description="${7:-}"
    local mode="${8:-}"
    local allow_patterns="${9:-}"
    local audit_log="${10:-}"
    local strict_reads="${11:-}"

    local name_upper="$(echo "$name" | tr '[:lower:]' '[:upper:]')"

    # Check if server already exists
    if grep -q "^SSH_SERVER_${name_upper}_HOST=" "$SSH_MANAGER_ENV" 2>/dev/null; then
        print_error "Server '$name' already exists"
        return 1
    fi

    # Ensure parent directory and .env file exist
    mkdir -p "$(dirname "$SSH_MANAGER_ENV")"
    touch "$SSH_MANAGER_ENV"

    # Backup .env file
    cp "$SSH_MANAGER_ENV" "$SSH_MANAGER_ENV.bak"

    # Add server configuration. Built before anything is written, so a value that
    # cannot be carried by the .env format (see env_line) leaves the file as it was.
    local block
    block="$(
        echo ""
        echo "# Server: $name"
        env_line "SSH_SERVER_${name_upper}_HOST" "$host" &&
        env_line "SSH_SERVER_${name_upper}_USER" "$user" &&
        env_line "SSH_SERVER_${name_upper}_PORT" "$port" || exit 1

        if [ "$auth_type" = "password" ]; then
            env_line "SSH_SERVER_${name_upper}_PASSWORD" "$auth_value" || exit 1
        else
            env_line "SSH_SERVER_${name_upper}_KEYPATH" "$auth_value" || exit 1
        fi

        if [ -n "$description" ]; then
            env_line "SSH_SERVER_${name_upper}_DESCRIPTION" "$description" quote || exit 1
        fi

        # Security mode (v3.5.0+) — only emit non-empty / non-default values to
        # keep generated .env diff-free for users who skip these prompts.
        if [ -n "$mode" ] && [ "$mode" != "unrestricted" ]; then
            env_line "SSH_SERVER_${name_upper}_MODE" "$mode" || exit 1
        fi
        if [ "$strict_reads" = "true" ]; then
            env_line "SSH_SERVER_${name_upper}_STRICT_READS" "true" || exit 1
        fi
        if [ -n "$allow_patterns" ]; then
            env_line "SSH_SERVER_${name_upper}_ALLOW_PATTERNS" "$allow_patterns" quote || exit 1
        fi
        if [ -n "$audit_log" ]; then
            env_line "SSH_SERVER_${name_upper}_AUDIT_LOG" "$audit_log" || exit 1
        fi
    )" || { rm -f "$SSH_MANAGER_ENV.bak"; return 1; }
    printf '%s\n' "$block" >> "$SSH_MANAGER_ENV"

    print_success "Server '$name' added successfully"
}

# Update server in .env
update_server_in_env() {
    local name="$1"
    local host="$2"
    local user="$3"
    local auth_type="$4"
    local auth_value="$5"
    local port="${6:-22}"
    local description="${7:-}"
    local default_dir="${8:-}"

    local name_upper="$(echo "$name" | tr '[:lower:]' '[:upper:]')"

    # Check if server exists
    if ! grep -q "^SSH_SERVER_${name_upper}_HOST=" "$SSH_MANAGER_ENV" 2>/dev/null; then
        print_error "Server '$name' not found"
        return 1
    fi

    # Backup .env file
    cp "$SSH_MANAGER_ENV" "$SSH_MANAGER_ENV.bak"

    # The settings this function writes replace, in place, the ones the server had;
    # every other setting of the server (mode, allow and deny patterns, audit log,
    # group, proxy jump, platform...) stays exactly as it was. It used to delete all
    # of them and write seven back, so editing a read-only server made it unrestricted.
    # A changed login method drops the old one (a password or a key path, not both).
    local block temp
    block=$(mktemp)
    temp=$(mktemp)
    (
        env_line "SSH_SERVER_${name_upper}_HOST" "$host" &&
        env_line "SSH_SERVER_${name_upper}_USER" "$user" &&
        env_line "SSH_SERVER_${name_upper}_PORT" "$port" || exit 1

        if [ "$auth_type" = "password" ]; then
            env_line "SSH_SERVER_${name_upper}_PASSWORD" "$auth_value" || exit 1
        else
            env_line "SSH_SERVER_${name_upper}_KEYPATH" "$auth_value" || exit 1
        fi

        if [ -n "$description" ]; then
            env_line "SSH_SERVER_${name_upper}_DESCRIPTION" "$description" quote || exit 1
        fi

        if [ -n "$default_dir" ]; then
            env_line "SSH_SERVER_${name_upper}_DEFAULT_DIR" "$default_dir" || exit 1
        fi
    ) > "$block" || { rm -f "$block" "$temp" "$SSH_MANAGER_ENV.bak"; return 1; }

    rewrite_server_lines "$name_upper" "HOST USER PORT PASSWORD KEYPATH DESCRIPTION DEFAULT_DIR" "$block" < "$SSH_MANAGER_ENV" > "$temp"
    # Written through the file, not renamed over it: its mode stays what it was.
    cat "$temp" > "$SSH_MANAGER_ENV"

    rm -f "$temp" "$block"
    print_success "Server '$name' updated successfully"
}

# Remove server from .env
remove_server_from_env() {
    local name="$1"
    local name_upper="$(echo "$name" | tr '[:lower:]' '[:upper:]')"
    
    if ! grep -q "^SSH_SERVER_${name_upper}_HOST=" "$SSH_MANAGER_ENV" 2>/dev/null; then
        print_error "Server '$name' not found"
        return 1
    fi
    
    # Backup .env file
    cp "$SSH_MANAGER_ENV" "$SSH_MANAGER_ENV.bak"
    
    # Remove all lines for this server, and only this server's (see SERVER_ENV_FIELDS)
    local temp=$(mktemp)
    rewrite_server_lines "$name_upper" "$SERVER_ENV_FIELDS" < "$SSH_MANAGER_ENV" > "$temp"
    cat "$temp" > "$SSH_MANAGER_ENV"
    rm -f "$temp"
    
    print_success "Server '$name' removed successfully"
}

# A value without the blanks around it: a .env line can end with some.
trimmed() {
    local value="$1"
    value="${value#"${value%%[![:space:]]*}"}"
    printf '%s' "${value%"${value##*[![:space:]]}"}"
}

# The address of server $1 in SSH_TARGET, and the options ssh needs in SSH_OPTS, each
# value one argument. They used to be pasted into one string that the shell cut at the
# blanks: a key path of `/dev/null -oProxyCommand=…` was an option, and one that holds
# a blank did not work at all.
server_connection() {
    local server="$1"
    local host user port keypath
    host="$(trimmed "$(get_server_config "$server" "HOST")")"
    user="$(trimmed "$(get_server_config "$server" "USER")")"
    port="$(trimmed "$(get_server_config "$server" "PORT")")"
    keypath="$(trimmed "$(get_server_config "$server" "KEYPATH")")"
    port="${port:-22}"

    if [ -z "$host" ] || [ -z "$user" ]; then
        print_error "Server '$server' not found${2:-}"
        return 1
    fi
    if [[ "$host" == -* ]]; then
        print_error "The HOST of server '$server' starts with '-', which ssh would read as an option"
        return 1
    fi
    if [[ "$user" == -* ]]; then
        print_error "The USER of server '$server' starts with '-', which ssh would read as an option"
        return 1
    fi
    if ! [[ "$port" =~ ^[0-9]+$ ]]; then
        print_error "The PORT of server '$server' is not a number"
        return 1
    fi

    SSH_TARGET="$user@$host"
    SSH_PORT="$port"
    SSH_OPTS=(-p "$port")
    if [ -n "$keypath" ]; then
        SSH_OPTS+=(-i "$keypath")
    fi
}

# The same options as the one string that `rsync -e` takes. rsync cuts it at the blanks
# itself, and reads quotes: a quote inside is written twice.
rsync_shell() {
    local words="ssh" word quote="'"
    for word in "${SSH_OPTS[@]}"; do
        if [[ "$word" == *[[:space:]\'\"]* ]]; then
            word="$quote${word//$quote/$quote$quote}$quote"
        fi
        words="$words $word"
    done
    printf '%s' "$words"
}

# Test SSH connection
test_ssh_connection() {
    local server="$1"
    server_connection "$server" " or incomplete configuration" || return 1
    local password=$(get_server_config "$server" "PASSWORD")

    print_info "Testing connection to $server ($SSH_TARGET:$SSH_PORT)..."

    local ssh_opts=(-o ConnectTimeout=10 -o StrictHostKeyChecking=no "${SSH_OPTS[@]}")
    local ssh_output=$(mktemp)
    local ssh_status

    if [ -n "$password" ]; then
        # Use sshpass if available
        if command -v sshpass >/dev/null 2>&1; then
            sshpass -p "$password" ssh "${ssh_opts[@]}" "$SSH_TARGET" "echo 'Connection successful'" > "$ssh_output" 2>&1
            ssh_status=$?
        else
            print_warning "sshpass not installed, cannot test password authentication"
            rm -f "$ssh_output"
            return 1
        fi
    else
        ssh "${ssh_opts[@]}" "$SSH_TARGET" "echo 'Connection successful'" > "$ssh_output" 2>&1
        ssh_status=$?
    fi

    if [ $ssh_status -eq 0 ]; then
        print_success "Connection successful"
        rm -f "$ssh_output"
        return 0
    else
        print_error "Connection failed"
        # Show error details if SSH_MANAGER_DEBUG is set
        if [ -n "$SSH_MANAGER_DEBUG" ]; then
            print_warning "Debug output:"
            cat "$ssh_output" | sed 's/^/  /'
        else
            print_info "Set SSH_MANAGER_DEBUG=1 to see detailed error output"
        fi
        rm -f "$ssh_output"
        return 1
    fi
}

# Validate server name
#
# Server names are baked into POSIX environment variable names of the form
# SSH_SERVER_<NAME>_HOST. POSIX env-var names are restricted to letters,
# digits and underscore — hyphens are NOT valid (issue #25). Allowing them
# silently produced keys like SSH_SERVER_WEB-SERVER_HOST that the Bash CLI
# happily wrote and re-read, but the MCP Node loader (which uses a strict
# /^SSH_SERVER_([A-Z0-9_]+)_HOST$/ regex) silently dropped — so the server
# appeared in `ssh-manager server list` but Claude Code saw zero servers.
#
# We now reject hyphens at the source. If a user pasted in a name with a
# hyphen, we suggest the underscore equivalent in the error message so the
# fix is one keystroke away.
validate_server_name() {
    local name="$1"

    # Check if name is empty
    if [ -z "$name" ]; then
        print_error "Server name cannot be empty"
        return 1
    fi

    # Reject hyphens with a targeted message and a copy-paste suggestion.
    if [[ "$name" == *-* ]]; then
        local suggested="${name//-/_}"
        print_error "Server name cannot contain '-' (POSIX env var names allow only letters, digits, underscore)"
        print_info "Try '$suggested' instead"
        return 1
    fi

    # Catch any other invalid characters
    if ! [[ "$name" =~ ^[a-zA-Z0-9_]+$ ]]; then
        print_error "Server name can only contain letters, digits and underscore"
        return 1
    fi

    # Check if name starts with a letter
    if ! [[ "$name" =~ ^[a-zA-Z] ]]; then
        print_error "Server name must start with a letter"
        return 1
    fi

    return 0
}

# Detect server entries in .env whose names contain characters that are
# silently dropped by the MCP Node loader. Used by `server list` to flag
# legacy entries created before the validation fix in #25.
# Echoes one invalid name per line.
list_invalid_server_names() {
    if [ ! -f "$SSH_MANAGER_ENV" ]; then
        return 0
    fi
    while IFS= read -r line; do
        if [[ "$line" =~ ^SSH_SERVER_(.+)_HOST= ]]; then
            local raw="${BASH_REMATCH[1]}"
            if ! [[ "$raw" =~ ^[A-Za-z0-9_]+$ ]]; then
                # Lowercase, matching load_servers' output convention
                printf '%s\n' "$(echo "$raw" | tr '[:upper:]' '[:lower:]')"
            fi
        fi
    done < "$SSH_MANAGER_ENV" | sort -u
}

# Check dependencies
# Only `ssh` is strictly required for the CLI to start.
# rsync is only needed by `ssh-manager sync`; on Windows + Git Bash it is not
# bundled by default, so requiring it here would block every other command
# (server add/list/test, exec, ssh, tunnel...). It is checked lazily by
# `cmd_sync` instead.
check_dependencies() {
    local missing=()

    # Check for required commands
    for cmd in ssh; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            missing+=("$cmd")
        fi
    done

    # Check for optional but recommended commands
    local optional=()
    for cmd in rsync jq sshpass; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            optional+=("$cmd")
        fi
    done

    if [ ${#missing[@]} -gt 0 ]; then
        print_error "Missing required dependencies: ${missing[*]}"
        print_info "Please install them and try again"
        return 1
    fi

    if [ ${#optional[@]} -gt 0 ]; then
        print_warning "Missing optional dependencies: ${optional[*]}"
        print_info "Some features may not work without them (rsync is needed for 'ssh-manager sync')"
    fi

    return 0
}

# Ensure a specific command is available; print an actionable error if not.
# Used by commands with feature-specific dependencies (e.g. cmd_sync needs rsync).
require_command() {
    local cmd="$1"
    local feature="${2:-this command}"
    if ! command -v "$cmd" >/dev/null 2>&1; then
        print_error "'$cmd' is required for $feature but was not found on PATH"
        case "$cmd" in
            rsync)
                print_info "Install rsync:"
                print_info "  • macOS:   brew install rsync"
                print_info "  • Debian:  sudo apt-get install rsync"
                print_info "  • Windows: install via MSYS2/Cygwin, or use WSL"
                ;;
        esac
        return 1
    fi
    return 0
}