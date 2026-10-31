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
  umask 077; printf '%s\n' "$3" > "$1"; chmod "$2" "$1"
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
[ -f "$REPO/dist/cli.js" ] || { echo "Build first: npm run build (in $REPO)." >&2; exit 1; }

# Node: copied into the install, because a node you own (Homebrew, nvm) is one your agent could replace.
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
[ -x "$NODE_BIN" ] || { echo "Node not found: pass --node /path/to/node (sudo may not see your PATH)." >&2; exit 1; }
# Version managers (asdf, nvm, volta) put a shim script on the PATH: copy the real binary.
NODE_BIN="$("$NODE_BIN" -p 'process.execPath')"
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

# Every folder above the code and the data must be root's alone: a folder your user can write
# lets your agent rename what's inside it and put its own in its place.
for dir in "$(dirname "$PREFIX")" "$(dirname "$DATA")"; do
  "$NODE_BIN" -e '
    const fs = require("fs"), path = require("path");
    for (let d = fs.realpathSync(process.argv[1]); ; d = path.dirname(d)) {
      const s = fs.statSync(d);
      if (s.uid !== 0 || (s.mode & 0o022 && !(s.mode & 0o1000))) { console.error(`${d} is writable by someone other than root; choose another location.`); process.exit(1); }
      if (d === path.dirname(d)) break;
    }' "$dir"
done

if [ -n "$MOVE_WALLET" ]; then
  [ -f "$MOVE_WALLET/passkey.json" ] || { echo "$MOVE_WALLET has no passkey.json: only passkey wallets can be moved into the service." >&2; exit 1; }
  [ ! -e "$DATA/$NETWORK" ] || { echo "$DATA/$NETWORK already exists; not overwriting it." >&2; exit 1; }
fi

echo "Installing Bitdrum ($NETWORK) as user $SVC_USER, on http://localhost:$PORT"

# 1. The service user: no login, no home outside its data directory.
if ! id "$SVC_USER" >/dev/null 2>&1; then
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

# 2. The code and node, owned by root: the service runs nothing your user can edit.
run rm -rf "$PREFIX"
run mkdir -p "$PREFIX/app"
run cp -R "$REPO/dist" "$REPO/node_modules" "$REPO/package.json" "$PREFIX/app/"
run cp "$NODE_BIN" "$PREFIX/node"
run chown -R root "$PREFIX"
run chmod -R go-w "$PREFIX"

# 3. The data: only the service user can read or write it.
run mkdir -p "$DATA"
if [ -n "$MOVE_WALLET" ]; then run mv "$MOVE_WALLET" "$DATA/$NETWORK"; fi
run chown -R "$SVC_USER" "$DATA"
run chmod 700 "$DATA"

SECRET=""
if [ -n "$MOVE_WALLET" ]; then SECRET="$(od -An -N20 -tx1 /dev/urandom | tr -d ' \n')"; fi

# 4. The service, with its settings readable by root only.
ORIGIN="http://localhost:$PORT"
if [ "$OS" = macos ]; then
  ENV_XML="<key>BITDRUM_HOME</key><string>$DATA</string>
    <key>BITDRUM_NETWORK</key><string>$NETWORK</string>
    <key>BITDRUM_PUBLIC_URL</key><string>$ORIGIN</string>
    <key>PORT</key><string>$PORT</string>"
  [ -n "$API_KEY" ] && ENV_XML="$ENV_XML
    <key>BREEZ_API_KEY</key><string>$API_KEY</string>"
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
  run touch "$LOG"
  run chmod 600 "$LOG"
  run launchctl bootout "system/$LABEL" 2>/dev/null || true
  run launchctl bootstrap system "$PLIST"
else
  run mkdir -p "$(dirname "$ENV_FILE")"
  ENV_TEXT="BITDRUM_HOME=$DATA
BITDRUM_NETWORK=$NETWORK
BITDRUM_PUBLIC_URL=$ORIGIN
PORT=$PORT"
  [ -n "$API_KEY" ] && ENV_TEXT="$ENV_TEXT
BREEZ_API_KEY=$API_KEY"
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
