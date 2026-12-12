#!/bin/bash
# Syntax, argument and guard checks of the image, packaging and update scripts.
# No root, loop devices or network needed.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
D="$DIR/.."
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FAILS=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$3', got '$2')"; fi; }
says() { if grep -qF -- "$2" "$TMP/out"; then ok "$1"; else fail "$1 ('$2' not in output: $(head -c 200 "$TMP/out"))"; fi; }

for s in create_image_ondevice.sh build_deb.sh check_system.sh audit_image.sh clean_image.sh create_image.sh update.sh; do
    bash -n "$D/$s" 2>"$TMP/out"; check "bash -n $s" "$?" 0
done

## create_image_ondevice.sh
ON="$D/create_image_ondevice.sh"
bash "$ON" > "$TMP/out" 2>&1; check "ondevice: no arguments: exit 2" "$?" 2
says "ondevice: usage printed" "Usage: sudo deploy/create_image_ondevice.sh"
bash "$ON" --help > "$TMP/out" 2>&1; check "ondevice: --help: exit 0" "$?" 0
bash "$ON" --bogus "$TMP" > "$TMP/out" 2>&1; check "ondevice: unknown option: exit 2" "$?" 2
bash "$ON" "$TMP" a b > "$TMP/out" 2>&1; check "ondevice: three arguments: exit 2" "$?" 2
bash "$ON" "$TMP/missing" > "$TMP/out" 2>&1; check "ondevice: missing output dir: exit 1" "$?" 1
says "ondevice: missing output dir reported" "output dir $TMP/missing does not exist"
bash "$ON" --backup "$TMP/missing" > "$TMP/out" 2>&1; check "ondevice: --backup missing output dir: exit 1" "$?" 1
bash "$ON" "$TMP" 'bad/name' > "$TMP/out" 2>&1; check "ondevice: name with slash: exit 1" "$?" 1
says "ondevice: bad name reported" "name may contain only"
if [ "$(id -u)" -ne 0 ]; then
    bash "$ON" "$TMP" > "$TMP/out" 2>&1; check "ondevice: without root: exit 1" "$?" 1
    says "ondevice: without root reported" "run as root"
    bash "$ON" --backup "$TMP" name > "$TMP/out" 2>&1; check "ondevice: --backup without root: exit 1" "$?" 1
fi
check "ondevice: nothing written to the output dir" "$(find "$TMP" -mindepth 1 -maxdepth 1 ! -name out | wc -l)" 0

## build_deb.sh
BD="$D/build_deb.sh"
bash "$BD" --help > "$TMP/out" 2>&1; check "build_deb: --help: exit 0" "$?" 0
bash "$BD" a b > "$TMP/out" 2>&1; check "build_deb: two arguments: exit 2" "$?" 2
bash "$BD" --bogus > "$TMP/out" 2>&1; check "build_deb: unknown option: exit 2" "$?" 2
if [ "$(id -u)" -ne 0 ]; then
    mkdir -p "$TMP/nojq"
    for c in dirname id; do ln -s "$(command -v "$c")" "$TMP/nojq/$c"; done
    PATH="$TMP/nojq" "$BASH" "$BD" "$TMP/dist" > "$TMP/out" 2>&1; check "build_deb: without jq: exit 1" "$?" 1
    says "build_deb: without jq: install hint" "install jq: sudo apt install jq"
    if command -v git >/dev/null && command -v node >/dev/null && command -v npm >/dev/null && command -v dpkg >/dev/null; then
        mkdir -p "$TMP/stub"
        printf '#!/bin/sh\nexit 0\n' > "$TMP/stub/jq"
        chmod +x "$TMP/stub/jq"
        PATH="$TMP/stub:$PATH" MAVLINK_ROUTERD="$TMP/missing" bash "$BD" "$TMP/dist" > "$TMP/out" 2>&1
        check "build_deb: missing MAVLINK_ROUTERD: exit 1" "$?" 1
        says "build_deb: missing MAVLINK_ROUTERD reported" "MAVLINK_ROUTERD: $TMP/missing not found"
    fi
    if [ -e "$TMP/dist" ]; then fail "build_deb: refused runs create no output dir"; else ok "build_deb: refused runs create no output dir"; fi
fi
if git -C "$D/.." check-ignore -q dist/x.deb 2>/dev/null; then ok "dist/ ignored by git"; else fail "dist/ ignored by git"; fi

## create_image.sh runs the audit around clean_image.sh
CI="$D/create_image.sh"
check "create_image: line order collect < clean < check" \
    "$(grep -nE 'audit_image.sh" collect|clean_image.sh" "|audit_image.sh" check' "$CI" | sed -E 's/.*(collect|clean_image|check).*/\1/' | tr '\n' ' ')" \
    "collect clean_image check "

check "ondevice: fstrim after the audit check, before umount" \
    "$(grep -nE 'audit_image.sh" check|^ *fstrim |^umount "\$R"' "$ON" | sed -E 's/.*(check|fstrim|umount).*/\1/' | tr '\n' ' ')" \
    "check fstrim umount "

# One part is renamed to <name>.img.xz; more parts keep their names
for size in 100 9000; do
    T=$(mktemp -d)
    head -c $((size * 1024)) /dev/urandom | split -b 4000K -d - "$T/n.img.xz.part"
    PARTS=("$T/n.img.xz.part"*)
    [ "${#PARTS[@]}" -eq 1 ] && mv "${PARTS[0]}" "$T/n.img.xz"
    check "ondevice: output files for ${size} KiB" "$(cd "$T" && ls | tr '\n' ' ')" \
        "$([ "$size" = 100 ] && echo "n.img.xz " || echo "n.img.xz.part00 n.img.xz.part01 n.img.xz.part02 ")"
    rm -rf "$T"
done
grep -qF 'PARTS=("$OUT/$NAME".img.xz.part*)' "$ON" && grep -qF 'mv "${PARTS[0]}" "$OUT/$NAME.img.xz"' "$ON" \
    && ok "ondevice: single part renamed" || fail "ondevice: single part renamed"

## update.sh
UP="$D/update.sh"
bash "$UP" --help > "$TMP/out" 2>&1; check "update: --help: exit 0" "$?" 0
says "update: usage printed" "Usage: deploy/update.sh"
bash "$UP" --bogus > "$TMP/out" 2>&1; check "update: unknown option: exit 2" "$?" 2
if [ "$(id -u)" -ne 0 ]; then
    UR="$TMP/up"
    UB="$TMP/upbin"
    UL="$TMP/up.log"
    mkdir -p "$UR/deploy" "$UR/python" "$UB"
    cp "$UP" "$UR/deploy/update.sh"
    printf '{"version":"9.9.9"}\n' > "$UR/package.json"
    stub() { printf '#!/bin/sh\necho "%s $*" >> "%s"\n%s\n' "$1" "$UL" "${3:-}" > "$2"; chmod +x "$2"; }
    stub sudo "$UB/sudo"
    stub npm "$UB/npm"
    stub curl "$UB/curl"
    stub git "$UB/git" 'case "$1" in rev-parse) echo abc1234 ;; diff) exit "${GIT_DIRTY:-0}" ;; esac'
    stub setup-venv.sh "$UR/python/setup-venv.sh"
    stub check_system.sh "$UR/deploy/check_system.sh"
    stub install_from_source.sh "$UR/deploy/install_from_source.sh" 'exit "${INSTALL_RC:-0}"'
    calls() { tr '\n' '|' < "$UL"; }

    : > "$UL"
    PATH="$UB:$PATH" bash "$UR/deploy/update.sh" > "$TMP/out" 2>&1; check "update: default: exit 0" "$?" 0
    check "update: default: steps in order" "$(calls)" "git diff --quiet HEAD --|git rev-parse --short HEAD|sudo apt-get update|sudo apt-get full-upgrade -y|git pull --ff-only|npm ci|npm run build|install_from_source.sh |curl -sf -o /dev/null http://127.0.0.1/|git rev-parse --short HEAD|check_system.sh |"
    says "update: versions printed" "Rpanion-server 9.9.9 abc1234 -> 9.9.9 abc1234"

    : > "$UL"
    PATH="$UB:$PATH" bash "$UR/deploy/update.sh" --venv --no-check > "$TMP/out" 2>&1
    check "update: options: exit 0" "$?" 0
    check "update: options: steps in order" "$(calls)" "git diff --quiet HEAD --|git rev-parse --short HEAD|sudo apt-get update|sudo apt-get full-upgrade -y|git pull --ff-only|npm ci|npm run build|setup-venv.sh |install_from_source.sh |curl -sf -o /dev/null http://127.0.0.1/|git rev-parse --short HEAD|"

    : > "$UL"
    PATH="$UB:$PATH" bash "$UR/deploy/update.sh" --no-upgrade > "$TMP/out" 2>&1; check "update: --no-upgrade rejected" "$?" 2

    : > "$UL"
    GIT_DIRTY=1 PATH="$UB:$PATH" bash "$UR/deploy/update.sh" > "$TMP/out" 2>&1; check "update: dirty checkout: exit 1" "$?" 1
    says "update: dirty checkout reported" "uncommitted changes"
    check "update: dirty checkout: nothing run" "$(calls)" "git diff --quiet HEAD --|"

    : > "$UL"
    INSTALL_RC=1 PATH="$UB:$PATH" bash "$UR/deploy/update.sh" > "$TMP/out" 2>&1; check "update: failed install: exit 1" "$?" 1
    if grep -q check_system "$UL"; then fail "update: failed install: no system check"; else ok "update: failed install: no system check"; fi
fi

if [ "$FAILS" -eq 0 ]; then echo "all passed"; else echo "$FAILS failed"; exit 1; fi
