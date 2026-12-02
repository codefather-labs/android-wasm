#!/bin/bash
# Remove what browser tests left behind when they were stopped (journal#304):
# headless Chrome profiles /tmp/kw-chrome-<pid>-<name> (unkernel's
# web/test/lib.mjs openPage) whose test process <pid> is gone, and any Chrome
# still running on such a profile. Only these profiles: the user's own Chrome
# and other projects' browsers are never touched.
for d in /tmp/kw-chrome-*; do
	[ -d "$d" ] || continue
	owner=$(basename "$d" | sed -E 's/^kw-chrome-([0-9]+)-.*/\1/')
	[ -n "$owner" ] && ps -p "$owner" >/dev/null 2>&1 && continue
	for p in $(ps -eo pid=,args= | awk -v d="--user-data-dir=$d" 'index($0, d) {print $1}'); do kill "$p" 2>/dev/null; done
	sleep 1
	rm -rf "$d" && echo "clean-browser: removed $d"
done
