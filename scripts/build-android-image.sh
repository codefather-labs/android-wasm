#!/bin/sh
# Build the guest's Android disk from a redroid image:
#   scripts/build-android-image.sh TAG OUT.ext4 [WORKDIR] [--preset devices/ID.toml]
# e.g. scripts/build-android-image.sh 15.0.0_64only-latest android15.ext4
# Pulls redroid/redroid:TAG for arm64, unpacks it with owners and xattrs,
# applies overlay/redroid (lines removed from redroid's container setup that do
# not fit a real kernel) and writes a 4 GiB ext4 image labelled kwandroid.
# With --preset, the device preset's identity is written into the image's
# build.prop files and OUT.preset.json is written beside the image for the
# driver (scripts/preset.py, spec journal#218); an invalid preset stops the
# build before anything is pulled.
# Needs docker, sudo (to keep file owners) and mke2fs >= 1.47.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
usage="usage: $0 TAG OUT.ext4 [WORKDIR] [--preset devices/ID.toml]"
preset=
set -- "$@" --end
while [ "$1" != --end ]; do
	case "$1" in
	--preset) preset="${2:?$usage}"; shift 2 ;;
	*) set -- "$@" "$1"; shift ;;
	esac
done
shift
tag="${1:?$usage}"
out="${2:?$usage}"
work="${3:-$(dirname "$out")}"
# The preset is read and checked as the user (tomllib, jsonschema), before
# any work; applied as root after the overlay.
preset_json=
if [ -n "$preset" ]; then
	preset_json=$(mktemp)
	python3 "$here/scripts/preset.py" validate "$preset" "$here/devices/schema.json" > "$preset_json"
	echo "preset: $preset is valid"
fi
image="redroid/redroid:$tag"
root="$work/root-$tag"
tar="$work/rootfs-$tag.tar"

docker pull --platform linux/arm64 "$image" >/dev/null
cid=$(docker create --platform linux/arm64 "$image")
docker export "$cid" -o "$tar"
docker rm "$cid" >/dev/null

sudo rm -rf "$root"
sudo mkdir -p "$root"
sudo tar --numeric-owner --xattrs --xattrs-include='*' -xpf "$tar" -C "$root"
rm -f "$tar"

# The overlay: delete the listed lines, and stop if one no longer matches.
grep -v '^#' "$here/overlay/redroid/delete-lines" | grep -v '^$' |
while IFS="$(printf '\t')" read -r file re; do
	f="$root/$file"
	if ! sudo grep -Eq -- "$re" "$f"; then
		echo "overlay: '$re' matches nothing in $file (redroid changed?)" >&2
		exit 1
	fi
	# Rewrite in place (same inode): keeps owner, mode and xattrs such as
	# security.selinux, which sed -i would drop with its new file.
	sudo python3 -I -c 'import re, sys
p, rx = sys.argv[1], re.compile(sys.argv[2])
with open(p, "r+") as f:
    lines = f.readlines()
    kept = [l for l in lines if not rx.search(l.rstrip("\n"))]
    if len(kept) == len(lines):
        sys.exit("overlay: python removed nothing (a regex only grep understands?)")
    f.seek(0); f.writelines(kept); f.truncate()' "$f" "$re" || exit 1
	echo "overlay: $file: removed /$re/"
done

# The overlay: add the listed lines that are not there yet (in place).
grep -v '^#' "$here/overlay/redroid/add-lines" | grep -v '^$' |
while IFS="$(printf '\t')" read -r file line; do
	f="$root/$file"
	if ! sudo test -f "$f"; then
		echo "overlay: $file does not exist (redroid changed?)" >&2
		exit 1
	fi
	if sudo grep -Fxq -- "$line" "$f"; then
		echo "overlay: $file: already has '$line'"
		continue
	fi
	sudo python3 -I -c 'import sys
p, line = sys.argv[1], sys.argv[2]
with open(p, "r+") as f:
    text = f.read()
    f.write(("" if text.endswith("\n") or not text else "\n") + line + "\n")' "$f" "$line"
	echo "overlay: $file: added '$line'"
done

# The overlay: whole files under overlay/redroid/files, put at the same path
# in the root (owner root, mode 0644, directories 0755). A file redroid
# already has stops the build: redroid changed, and the overlay must be
# revisited rather than overwrite it.
if [ -d "$here/overlay/redroid/files" ]; then
	(cd "$here/overlay/redroid/files" && find . -type f) | while read -r rel; do
		rel=${rel#./}
		if sudo test -e "$root/$rel"; then
			echo "overlay: $rel already exists in redroid (redroid changed?)" >&2
			exit 1
		fi
		case "$rel" in */bin/*) mode=0755 ;; *) mode=0644 ;; esac
		sudo install -D -m "$mode" -o 0 -g 0 "$here/overlay/redroid/files/$rel" "$root/$rel"
		echo "overlay: added file $rel"
	done || exit 1
fi

# The overlay: small helpers from overlay/redroid/src/*.c, built static for
# arm64 with zig (ZIG, default ~/.local/opt/zig-x86_64-linux-0.16.0/zig) and
# installed as vendor/bin/NAME (root, 0755); an existing file stops the build.
if [ -d "$here/overlay/redroid/src" ]; then
	zig=${ZIG:-$HOME/.local/opt/zig-x86_64-linux-0.16.0/zig}
	tmp=$(mktemp -d)
	for c in "$here"/overlay/redroid/src/*.c; do
		name=$(basename "$c" .c)
		if sudo test -e "$root/vendor/bin/$name"; then
			echo "overlay: vendor/bin/$name already exists in redroid (redroid changed?)" >&2
			exit 1
		fi
		"$zig" cc -target aarch64-linux-musl -static -O2 -s -Wall -o "$tmp/$name" "$c" || exit 1
		sudo install -D -m 0755 -o 0 -g 0 "$tmp/$name" "$root/vendor/bin/$name"
		echo "overlay: built vendor/bin/$name"
	done
	rm -rf "$tmp"
fi

# The device preset: identity into build.prop, OUT.preset.json beside the image.
rm -f "$out.preset.json"
if [ -n "$preset_json" ]; then
	sudo python3 -I "$here/scripts/preset.py" apply "$root" "$preset_json" "$out.preset.json"
	sudo chown "$(id -u):$(id -g)" "$out.preset.json"
	rm -f "$preset_json"
fi

rm -f "$out"
sudo mke2fs -q -t ext4 -L kwandroid -d "$root" -E root_owner=0:0 "$out" 4G
sudo chown "$(id -u):$(id -g)" "$out"
echo "image: $out ($(sudo grep -E '^ro\.build\.version\.(release|sdk)=' "$root/system/build.prop" | tr '\n' ' '))"
