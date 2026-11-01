#!/bin/bash
# Runs Bitdrum as its own OS user on this machine, listening on localhost
# only, so an AI agent running as you can't read or change its files: the
# wallet data, the database, its settings, or the code it runs (audit C2, H6).
# Your agent reaches it over MCP at http://localhost:<port>, like any client.
#
#   npm run build
#   sudo scripts/install-service.sh [--network mainnet|regtest] [--port 8787]
#        [--api-key KEY] [--node /path/to/node] [--move-wallet DIR] [--dry-run]
#   sudo scripts/install-service.sh --uninstall [--purge]
#
# macOS (launchd, user _bitdrum) and Linux (systemd, user bitdrum).
# --move-wallet moves an existing local passkey wallet (e.g. ~/.bitdrum/mainnet)
# into the service as its owner wallet, reached with a secret connector URL.
# --dry-run prints what it would do without changing anything.
set -euo pipefail
umask 077

NETWORK=mainnet
PORT=8787
API_KEY="${BREEZ_API_KEY:-}"
NODE_BIN=""
MOVE_WALLET=""
DRY_RUN=0
UNINSTALL=0
PURGE=0
REPO="$(cd "$(dirname "$0")/.." && pwd)"

while [ $# -gt 0 ]; do
  case "$1" in
    --network) NETWORK="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --api-key) API_KEY="$2"; shift 2 ;;
    --node) NODE_BIN="$2"; shift 2 ;;
    --move-wallet) MOVE_WALLET="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

# Privileged file/service operations must not resolve tools from an agent's PATH.
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
INSTALLER_NODE_PATH="$PATH"
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
unset NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH DYLD_FRAMEWORK_PATH

case "$(uname -s)" in
  Darwin)
    OS=macos; SVC_USER=_bitdrum; PREFIX=/Library/Bitdrum; DATA=/var/bitdrum
    PLIST=/Library/LaunchDaemons/xyz.bitdrum.mcp.plist; LABEL=xyz.bitdrum.mcp; LOG=/var/log/bitdrum.log ;;
  Linux)
    OS=linux; SVC_USER=bitdrum; PREFIX=/opt/bitdrum; DATA=/var/lib/bitdrum
    UNIT=/etc/systemd/system/bitdrum.service; ENV_FILE=/etc/bitdrum/env ;;
  *) echo "Only macOS and Linux are supported." >&2; exit 1 ;;
esac

run() {
  if [ "$DRY_RUN" = 1 ]; then printf '  would run:'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}
write_file() { # path mode content
  if [ "$DRY_RUN" = 1 ]; then printf '  would write %s (mode %s):\n%s\n' "$1" "$2" "$3" | sed 's/^/    /'; return; fi
  # A new file can inherit read ACLs despite umask. Publish a fresh inode so
  # a reader holding the old file open cannot observe the new configuration.
  local private_stage_dir private_stage
  umask 077; private_stage_dir="$(mktemp -d "$(dirname "$1")/.bitdrum-private.XXXXXXXX")"
  if [ "$OS" = macos ]; then chmod -N "$private_stage_dir" || { rm -rf "$private_stage_dir"; return 1; }; fi
  chmod 700 "$private_stage_dir" || { rm -rf "$private_stage_dir"; return 1; }
  # Revoke inherited directory access before a file exists, so an outsider
  # cannot open the empty file early and keep reading through that descriptor.
  private_stage="$private_stage_dir/content"
  touch "$private_stage" || { rm -rf "$private_stage_dir"; return 1; }
  chmod "$2" "$private_stage" || { rm -rf "$private_stage_dir"; return 1; }
  printf '%s\n' "$3" > "$private_stage" || { rm -rf "$private_stage_dir"; return 1; }
  mv -f "$private_stage" "$1" || { rm -rf "$private_stage_dir"; return 1; }
  rmdir "$private_stage_dir"
}

if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" -ne 0 ]; then echo "Run this with sudo." >&2; exit 1; fi

if [ "$UNINSTALL" = 1 ]; then
  if [ "$OS" = macos ]; then
    run launchctl bootout "system/$LABEL" || true
    run rm -f "$PLIST"
  else
    run systemctl disable --now bitdrum || true
    run rm -f "$UNIT" "$ENV_FILE"
    run systemctl daemon-reload
  fi
  run rm -rf "$PREFIX"
  if [ "$PURGE" = 1 ]; then run rm -rf "$DATA"; else echo "Kept the wallet data in $DATA (remove it with --purge only once you've moved the funds)."; fi
  exit 0
fi

case "$NETWORK" in mainnet|regtest) ;; *) echo "--network must be mainnet or regtest" >&2; exit 1 ;; esac
case "$PORT" in ''|*[!0-9]*) echo "--port must be a number" >&2; exit 1 ;; esac
[ "${#PORT}" -le 5 ] && [ "$((10#$PORT))" -ge 1 ] && [ "$((10#$PORT))" -le 65535 ] || { echo "--port must be between 1 and 65535" >&2; exit 1; }
[ -f "$REPO/dist/cli.js" ] || { echo "Build first: npm run build (in $REPO)." >&2; exit 1; }

# Node: copied into the install, because a node you own (Homebrew, nvm) is one your agent could replace.
[ -x "$NODE_BIN" ] || { echo "Node not found: pass --node /path/to/node (sudo may not see your PATH)." >&2; exit 1; }
# Version managers (asdf, nvm, volta) put a shim script on the PATH: copy the real binary.
NODE_BIN="$(PATH="$INSTALLER_NODE_PATH" "$NODE_BIN" -p 'process.execPath')"
unset INSTALLER_NODE_PATH
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || { echo "Node 22 or later is required (found $("$NODE_BIN" -v))." >&2; exit 1; }

# The Breez API key (mainnet needs one): --api-key, BREEZ_API_KEY, or the repo's .env / src/.env.
if [ -z "$API_KEY" ]; then
  for f in "$REPO/.env" "$REPO/src/.env"; do
    if [ -f "$f" ]; then API_KEY="$(sed -nE 's/^(BREEZ_API_KEY|Breez_SDK)=//p' "$f" | head -n 1 | tr -d "\"'")"; fi
    [ -n "$API_KEY" ] && break
  done
fi
if [ "$NETWORK" = mainnet ] && [ -z "$API_KEY" ]; then echo "Mainnet needs a Breez API key: pass --api-key." >&2; exit 1; fi
case "$API_KEY" in *$'\n'*|*$'\r'*) echo "The Breez API key cannot contain control characters." >&2; exit 1 ;; esac
if printf '%s' "$API_KEY" | LC_ALL=C grep -q '[[:cntrl:]]'; then echo "The Breez API key cannot contain control characters." >&2; exit 1; fi
xml_escape() {
  printf '%s' "$1" | sed -e 's/\&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}
env_escape() { local value="$1"; value="${value//\\/\\\\}"; value="${value//\"/\\\"}"; printf '%s' "$value"; }

# Every folder above the code and the data must be root's alone: a folder your user can write
# lets your agent rename what's inside it and put its own in its place.
for dir in "$(dirname "$PREFIX")" "$(dirname "$DATA")"; do
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" root "$dir"
done
# Protect the config/log directories as well, including a not-yet-created
# Linux environment directory. These files must never redirect privileged writes.
if [ "$OS" = macos ]; then SERVICE_FILES=("$PLIST" "$LOG"); else SERVICE_FILES=("$UNIT" "$ENV_FILE"); fi
for file in "${SERVICE_FILES[@]}"; do
  [ ! -L "$file" ] || { echo "$file must not be a symlink." >&2; exit 1; }
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" root "$file" --allow-missing
done
if [ -e "$DATA" ] || [ -L "$DATA" ]; then
  SERVICE_UID="$(id -u "$SVC_USER" 2>/dev/null || true)"
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" data "$DATA" "$SERVICE_UID"
fi

if [ -n "$MOVE_WALLET" ]; then
  MOVE_WALLET="$("$NODE_BIN" -e 'console.log(require("path").resolve(process.argv[1]))' "$MOVE_WALLET")"
  [ ! -L "$MOVE_WALLET" ] || { echo "--move-wallet must be a real directory, not a symlink." >&2; exit 1; }
  [ -f "$MOVE_WALLET/passkey.json" ] || { echo "$MOVE_WALLET has no passkey.json: only passkey wallets can be moved into the service." >&2; exit 1; }
  [ ! -e "$DATA/$NETWORK" ] && [ ! -L "$DATA/$NETWORK" ] || { echo "$DATA/$NETWORK already exists; not overwriting it." >&2; exit 1; }
fi
[ ! -L "$DATA" ] || { echo "$DATA must not be a symlink." >&2; exit 1; }

# Keep the original owner connector valid across reinstalls. An owner wallet
# without its root-protected secret requires recovery before changing anything.
SECRET=""
if [ -z "$MOVE_WALLET" ] && [ -f "$DATA/$NETWORK/passkey.json" ]; then
  if [ "$OS" = macos ]; then EXISTING_CONFIG="$PLIST"; else EXISTING_CONFIG="$ENV_FILE"; fi
  SECRET="$("$NODE_BIN" "$REPO/scripts/service-isolation.mjs" secret "$EXISTING_CONFIG")" || {
    echo "Existing owner wallet found; restore its trusted connector-secret configuration before reinstalling." >&2; exit 1;
  }
fi

echo "Installing Bitdrum ($NETWORK) as user $SVC_USER, on http://localhost:$PORT"

# Validate a private, detached copy before stopping or replacing a working service.
# Homebrew Node can retain user-writable dylib dependencies even after its binary
# is copied. Such runtimes and application links escaping this copy are rejected.
STAGE=""; BACKUP=""; REPLACED=0; INSTALLED=0; WALLET_STAGE=""
cleanup() {
  local status=$?
  if [ "$DRY_RUN" = 0 ]; then
    if [ "$INSTALLED" = 0 ] && [ "$REPLACED" = 1 ]; then
      rm -rf "$PREFIX"
      [ -z "$BACKUP" ] || mv "$BACKUP" "$PREFIX"
    fi
    [ -z "$STAGE" ] || rm -rf "$STAGE"
    [ -z "$WALLET_STAGE" ] || rm -rf "$WALLET_STAGE"
  fi
  return "$status"
}
trap cleanup EXIT
if [ "$DRY_RUN" = 1 ]; then
  echo "  would stage and validate copied code, native libraries and relocated Node before replacing $PREFIX"
else
  STAGE="$(mktemp -d "$(dirname "$PREFIX")/.bitdrum-install.XXXXXXXX")"
  mkdir "$STAGE/app"
  cp -R "$REPO/dist" "$REPO/node_modules" "$REPO/package.json" "$STAGE/app/"
  cp "$NODE_BIN" "$STAGE/node"
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" tree "$STAGE"
  chmod -R a+rX,go-w "$STAGE/app"
  chmod 755 "$STAGE/node"
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" install "$STAGE"
  "$STAGE/node" -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1); const r = require("module").createRequire(process.argv[1]); const Database = r("better-sqlite3"); new Database(":memory:").close()' "$STAGE/app/package.json"
  if [ -n "$MOVE_WALLET" ]; then
    WALLET_STAGE="$(mktemp -d "$(dirname "$DATA")/.bitdrum-wallet.XXXXXXXX")"
    cp -R "$MOVE_WALLET/." "$WALLET_STAGE/"
    "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" wallet "$WALLET_STAGE"
    find "$WALLET_STAGE" -type d -exec chmod 700 {} +
    find "$WALLET_STAGE" -type f -exec chmod 600 {} +
  fi
fi

# 1. The service user: no login, no home outside its data directory.
if id "$SVC_USER" >/dev/null 2>&1; then
  if [ "$OS" = macos ]; then
    SERVICE_HOME="$(dscl . -read "/Users/$SVC_USER" NFSHomeDirectory | sed 's/^NFSHomeDirectory: //')"
    SERVICE_SHELL="$(dscl . -read "/Users/$SVC_USER" UserShell | sed 's/^UserShell: //')"
  else
    SERVICE_HOME="$(getent passwd "$SVC_USER" | cut -d: -f6)"
    SERVICE_SHELL="$(getent passwd "$SVC_USER" | cut -d: -f7)"
  fi
  "$NODE_BIN" "$REPO/scripts/service-isolation.mjs" account "$(id -u "$SVC_USER")" "$SERVICE_HOME" "$SERVICE_SHELL" "$(id -gn "$SVC_USER")" "$DATA" "$SVC_USER"
else
  if [ "$OS" = macos ]; then
    ID=400; while dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$ID" || dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$ID"; do ID=$((ID + 1)); done
    run dscl . -create "/Groups/$SVC_USER"
    run dscl . -create "/Groups/$SVC_USER" PrimaryGroupID "$ID"
    run dscl . -create "/Groups/$SVC_USER" Password '*'
    run dscl . -create "/Users/$SVC_USER"
    run dscl . -create "/Users/$SVC_USER" UniqueID "$ID"
    run dscl . -create "/Users/$SVC_USER" PrimaryGroupID "$ID"
    run dscl . -create "/Users/$SVC_USER" UserShell /usr/bin/false
    run dscl . -create "/Users/$SVC_USER" NFSHomeDirectory "$DATA"
    run dscl . -create "/Users/$SVC_USER" RealName "Bitdrum wallet service"
    run dscl . -create "/Users/$SVC_USER" Password '*'
    run dscl . -create "/Users/$SVC_USER" IsHidden 1
  else
    run useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
  fi
fi

# 2. Stop the previous process only after validation, then replace the code.
if [ "$OS" = macos ]; then
  if launchctl print "system/$LABEL" >/dev/null 2>&1; then run launchctl bootout "system/$LABEL"; fi
else
  if systemctl is-active --quiet bitdrum; then run systemctl stop bitdrum; fi
fi
if [ "$DRY_RUN" = 1 ]; then
  echo "  would replace $PREFIX with the validated staged installation"
else
  if [ -e "$PREFIX" ] || [ -L "$PREFIX" ]; then BACKUP="$STAGE.previous"; mv "$PREFIX" "$BACKUP"; fi
  REPLACED=1
  mv "$STAGE" "$PREFIX"; STAGE=""
  chmod 755 "$PREFIX"
fi

# 3. The data: only the service user can read or write it.
run mkdir -p "$DATA"
# chmod's mode bits do not revoke macOS ACL grants from an existing data tree.
# Clear them before transferring ownership or exposing a migrated snapshot.
if [ "$OS" = macos ]; then run chmod -RN "$DATA"; fi
run chmod 700 "$DATA"
if [ -n "$MOVE_WALLET" ]; then
  if [ "$DRY_RUN" = 1 ]; then echo "  would install a private wallet snapshot in $DATA/$NETWORK";
  else mv "$WALLET_STAGE" "$DATA/$NETWORK"; WALLET_STAGE=""; fi
fi
run chown -R "$SVC_USER" "$DATA"

if [ -n "$MOVE_WALLET" ]; then SECRET="$(od -An -N20 -tx1 /dev/urandom | tr -d ' \n')"; fi

# 4. The service, with its settings readable by root only.
ORIGIN="http://localhost:$PORT"
if [ "$OS" = macos ]; then
  ENV_XML="<key>BITDRUM_HOME</key><string>$DATA</string>
    <key>BITDRUM_NETWORK</key><string>$NETWORK</string>
    <key>BITDRUM_PUBLIC_URL</key><string>$ORIGIN</string>
    <key>PORT</key><string>$PORT</string>"
  [ -n "$API_KEY" ] && ENV_XML="$ENV_XML
    <key>BREEZ_API_KEY</key><string>$(xml_escape "$API_KEY")</string>"
  [ -n "$SECRET" ] && ENV_XML="$ENV_XML
    <key>BITDRUM_SECRET</key><string>$SECRET</string>"
  write_file "$PLIST" 600 "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>UserName</key><string>$SVC_USER</string>
  <key>GroupName</key><string>$SVC_USER</string>
  <key>ProgramArguments</key><array><string>$PREFIX/node</string><string>$PREFIX/app/dist/cli.js</string><string>serve</string><string>--http</string></array>
  <key>EnvironmentVariables</key><dict>
    $ENV_XML
  </dict>
  <key>WorkingDirectory</key><string>$DATA</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>"
  run chown root:wheel "$PLIST"
  write_file "$LOG" 600 ""
  run launchctl bootout "system/$LABEL" 2>/dev/null || true
  run launchctl bootstrap system "$PLIST"
else
  run mkdir -p "$(dirname "$ENV_FILE")"
  ENV_TEXT="BITDRUM_HOME=$DATA
BITDRUM_NETWORK=$NETWORK
BITDRUM_PUBLIC_URL=$ORIGIN
PORT=$PORT"
  [ -n "$API_KEY" ] && ENV_TEXT="$ENV_TEXT
BREEZ_API_KEY=\"$(env_escape "$API_KEY")\""
  [ -n "$SECRET" ] && ENV_TEXT="$ENV_TEXT
BITDRUM_SECRET=$SECRET"
  write_file "$ENV_FILE" 600 "$ENV_TEXT"
  write_file "$UNIT" 644 "[Unit]
Description=Bitdrum wallet MCP server
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
Group=$SVC_USER
EnvironmentFile=$ENV_FILE
WorkingDirectory=$DATA
ExecStart=$PREFIX/node $PREFIX/app/dist/cli.js serve --http
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$DATA
PrivateTmp=yes

[Install]
WantedBy=multi-user.target"
  run systemctl daemon-reload
  run systemctl enable --now bitdrum
fi

INSTALLED=1
if [ -n "$BACKUP" ]; then run rm -rf "$BACKUP"; BACKUP=""; fi
# The snapshot has separate inodes, so a descriptor opened before migration
# cannot modify the service's copy. Keep the source available if startup fails.
if [ -n "$MOVE_WALLET" ]; then run rm -rf -- "$MOVE_WALLET"; fi

echo
echo "Bitdrum runs as $SVC_USER on $ORIGIN (this machine only)."
if [ -n "$SECRET" ]; then
  echo "Your moved wallet is reached at:  $ORIGIN/mcp/$SECRET"
  echo "Keep that URL private. Add it to your agent, for example:"
  echo "  claude mcp add --transport http bitdrum $ORIGIN/mcp/$SECRET"
else
  echo "Next: open $ORIGIN, create your wallet with your passkey, copy your connector URL, then:"
  echo "  claude mcp add --transport http bitdrum <your connector URL>"
fi
echo "Then remove any old local (stdio) Bitdrum entry from your MCP client config."
