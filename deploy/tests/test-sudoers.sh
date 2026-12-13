#!/bin/bash
# Checks server/rpanion-sudoers, installed by debian/postinst and deploy/install_from_source.sh.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
POSTINST="$DIR/../../debian/postinst"
INSTALL="$DIR/../install_from_source.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0

cp "$DIR/../../server/rpanion-sudoers" "$TMP/sudoers"

if sudo visudo -cf "$TMP/sudoers" >/dev/null; then
    echo "ok   - sudoers syntax valid"
else
    echo "FAIL - sudoers syntax invalid"; FAILS=$((FAILS + 1))
fi

if grep -Eq '/ip \*' "$TMP/sudoers"; then
    echo "FAIL - unrestricted ip rule present"; FAILS=$((FAILS + 1))
else
    echo "ok   - no unrestricted ip rule"
fi

if grep -Eq 'rpanion-system *(,|$)' "$TMP/sudoers"; then
    echo "FAIL - rpanion-system allowed with arbitrary arguments"; FAILS=$((FAILS + 1))
else
    echo "ok   - rpanion-system limited to explicit subcommands"
fi

for f in "$TMP/sudoers" "$TMP/sudoers-configure"; do
    [ -f "$f" ] || sed -n "/<<'SUDOERS'/,/^SUDOERS\$/p" "$DIR/../configure_system.sh" | sed '1d;$d' > "$f"
    if grep -Eq 'rpanion-system wfb \*' "$f"; then
        echo "FAIL - $(basename "$f"): bare wfb wildcard rule present"; FAILS=$((FAILS + 1))
    else
        echo "ok   - $(basename "$f"): no bare wfb wildcard rule"
    fi
done

for rule in '/usr/sbin/ip addr add \* dev \*' '/usr/sbin/ip addr del \* dev \*' '/usr/bin/nmcli \*' '/usr/sbin/pppd \*' '/usr/local/sbin/rpanion-system hostname \*' '/usr/local/sbin/rpanion-system sshpassword' '/usr/local/sbin/rpanion-system factoryreset' '/usr/local/sbin/rpanion-system wfb apply \*' '/usr/local/sbin/rpanion-system wfb install \*' '/usr/local/sbin/rpanion-system wfb enable' '/usr/local/sbin/rpanion-system wfb disable' '/usr/local/sbin/rpanion-system wfb restart' '/usr/local/sbin/rpanion-system wfb stop' '/usr/bin/systemctl start rpanion-terminal' '/usr/bin/systemctl stop --no-block rpanion-terminal' '/usr/bin/systemctl restart --no-block rpanion-server' '\(#1000\) NOPASSWD: /usr/bin/tmux -N -S /run/rpanion-terminal/tmux.sock \*$'; do
    if grep -Eq "$rule" "$TMP/sudoers"; then
        echo "ok   - rule present: $rule"
    else
        echo "FAIL - rule missing: $rule"; FAILS=$((FAILS + 1))
    fi
done

# The polled commands are the only ones without a log entry; the alias must be exactly those
# commands and must not be a catch-all.
check_poll_alias() {
    local file="$1" label="$2" alias sock='\/usr\/bin\/tmux -N -S \/run\/rpanion-terminal\/tmux\.sock'
    alias=$(sed -n -E ':a;/\\$/{N;s/\\\n */ /;ba};s/^Cmnd_Alias +([A-Z_]*TMUX_POLL[A-Z_]*) *= *'"$sock"' list-windows \*, *'"$sock"' list-panes -a -F \*$/\1/p' "$file")
    if [ -z "$alias" ]; then
        echo "FAIL - $label: poll alias for 'tmux ... list-windows *' and 'list-panes -a -F *' missing"; FAILS=$((FAILS + 1)); return
    fi
    echo "ok   - $label: poll alias $alias is limited to list-windows and list-panes"
    if grep -Eq "^Defaults!$alias +!log_allowed, *!pam_session *$" "$file"; then
        echo "ok   - $label: $alias is not logged and opens no PAM session"
    else
        echo "FAIL - $label: Defaults for $alias missing"; FAILS=$((FAILS + 1))
    fi
    if [ "$(grep -c "^Cmnd_Alias" "$file")" -eq 1 ] && ! grep -Eq "^Defaults.*(tmux|sock)" "$file"; then
        echo "ok   - $label: no other command has its logging changed"
    else
        echo "FAIL - $label: unexpected Cmnd_Alias or Defaults line"; FAILS=$((FAILS + 1))
    fi
}
check_poll_alias "$TMP/sudoers" "rpanion-sudoers"

for f in "$POSTINST" "$INSTALL"; do
    if grep -q 'visudo -cf' "$f" && grep -q 'rpanion-sudoers' "$f"; then
        echo "ok   - $(basename "$f") installs rpanion-sudoers after a visudo check"
    else
        echo "FAIL - $(basename "$f") does not install rpanion-sudoers with a visudo check"; FAILS=$((FAILS + 1))
    fi
done

# Fragment written by deploy/configure_system.sh (image builds)
CONFIGURE="$DIR/../configure_system.sh"
sed -n "/<<'SUDOERS'/,/^SUDOERS$/p" "$CONFIGURE" | sed '1d;$d' > "$TMP/sudoers-configure"
if sudo visudo -cf "$TMP/sudoers-configure" >/dev/null; then
    echo "ok   - configure_system.sh sudoers syntax valid"
else
    echo "FAIL - configure_system.sh sudoers syntax invalid"; FAILS=$((FAILS + 1))
fi
for rule in 'rpanion-system wfb apply \*' 'rpanion-system wfb install \*' 'rpanion-system wfb enable' 'rpanion-system wfb disable' 'rpanion-system wfb restart' 'rpanion-system wfb stop' 'systemctl start rpanion-terminal' 'systemctl stop --no-block rpanion-terminal' 'systemctl restart --no-block rpanion-server' '\(#1000\) NOPASSWD: /usr/bin/tmux -N -S /run/rpanion-terminal/tmux.sock \*$'; do
    if grep -Eq "$rule" "$TMP/sudoers-configure"; then
        echo "ok   - configure_system.sh rule present: $rule"
    else
        echo "FAIL - configure_system.sh rule missing: $rule"; FAILS=$((FAILS + 1))
    fi
done

check_poll_alias "$TMP/sudoers-configure" "configure_system.sh"

# Both fragments can be installed on one device; an alias defined in both is a sudoers error
cat "$TMP/sudoers" "$TMP/sudoers-configure" > "$TMP/sudoers-both"
if sudo visudo -cf "$TMP/sudoers-both" >/dev/null; then
    echo "ok   - both fragments together are valid"
else
    echo "FAIL - both fragments together are invalid"; FAILS=$((FAILS + 1))
fi

# Unit files, with the installed paths pointed at the repository copies
if command -v systemd-analyze >/dev/null; then
    DEPLOY="$(cd "$DIR/.." && pwd)"
    for unit in rpanion-terminal.service; do
        sed -e "s#/usr/local/lib/rpanion-terminal/stop.sh#$DEPLOY/rpanion-terminal-stop.sh#" \
            -e "s#/usr/local/sbin/rpanion-system#$DIR/../../server/rpanion-system.sh#" "$DEPLOY/$unit" > "$TMP/$unit"
        if systemd-analyze verify --man=no "$TMP/$unit" 2>"$TMP/verify.err"; then
            echo "ok   - systemd-analyze verify $unit"
        else
            cat "$TMP/verify.err"; echo "FAIL - systemd-analyze verify $unit"; FAILS=$((FAILS + 1))
        fi
    done
fi

[ "$FAILS" -eq 0 ] && echo "all passed" || { echo "$FAILS failed"; exit 1; }
