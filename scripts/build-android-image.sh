#!/bin/sh
# Build the guest's Android disk from a redroid image:
#   scripts/build-android-image.sh TAG OUT.ext4 [WORKDIR]
# e.g. scripts/build-android-image.sh 15.0.0_64only-latest android15.ext4
# Pulls redroid/redroid:TAG for arm64, unpacks it with owners and xattrs,
# applies overlay/redroid (lines removed from redroid's container setup that do
# not fit a real kernel) and writes a 4 GiB ext4 image labelled kwandroid.
# Needs docker, sudo (to keep file owners) and mke2fs >= 1.47.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
tag="${1:?usage: $0 TAG OUT.ext4 [WORKDIR]}"
out="${2:?usage: $0 TAG OUT.ext4 [WORKDIR]}"
work="${3:-$(dirname "$out")}"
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
    kept = [l for l in f if not rx.search(l.rstrip("\n"))]
    f.seek(0); f.writelines(kept); f.truncate()' "$f" "$re"
	echo "overlay: $file: removed /$re/"
done

rm -f "$out"
sudo mke2fs -q -t ext4 -L kwandroid -d "$root" -E root_owner=0:0 "$out" 4G
sudo chown "$(id -u):$(id -g)" "$out"
echo "image: $out ($(sudo grep -E '^ro\.build\.version\.(release|sdk)=' "$root/system/build.prop" | tr '\n' ' '))"
