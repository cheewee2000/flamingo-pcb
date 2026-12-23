#!/bin/sh
# A stand-in for `java` used by route.test.ts (no JVM needed).
#
# It records how it was called into $FAKE_JAVA_DIR (args.txt, one argument per
# line, and a copy of the freerouting.json it was pointed at), prints progress
# lines in Freerouting 2.6's format, and then, by $FAKE_JAVA_MODE:
#   ok    writes a small SES to the -do path and exits 0
#   hang  starts a child `sleep` (pid in child.pid) and waits on it, the way a
#         java launcher script that does not exec leaves the JVM as a child
#   quiet as hang, but prints no pass lines first
out=""
prev=""
for a in "$@"; do
  [ "$prev" = "-do" ] && out="$a"
  prev="$a"
done
printf '%s\n' "$@" > "$FAKE_JAVA_DIR/args.txt"
cp "$FREEROUTING__USER_DATA_PATH/freerouting.json" "$FAKE_JAVA_DIR/freerouting.json"

if [ "$FAKE_JAVA_MODE" != "quiet" ]; then
  echo "2026-12-22 17:29:26.109 INFO   [63C9DA\\D3F2D2] Fanout pass #9 on board 'aa' completed in 0.11 seconds with 2 SMD pins fanouted, 0 not routed."
  echo "2026-12-22 17:29:26.482 INFO   [63C9DA\\D3F2D2] Auto-routing stage started on board 'aa' with baseline score 573.33 for 8 unrouted items."
  echo "2026-12-22 17:29:33.000 INFO   [63C9DA\\D3F2D2] Auto-routing pass #1 on board 'aa' was completed in 6.92 seconds with score 905.66 (15 unrouted and 1 violation), using 12.18 CPU seconds."
  echo "2026-12-22 17:29:37.000 INFO   [63C9DA\\D3F2D2] Auto-routing pass #2 on board 'bb' was completed in 3.73 seconds with score 949.69 (8 unrouted and 1 violation), using 16.14 CPU seconds."
fi

case "$FAKE_JAVA_MODE" in
  hang|quiet)
    sleep 60 &
    echo $! > "$FAKE_JAVA_DIR/child.pid"
    wait
    ;;
  *)
    echo "2026-12-22 17:29:40.000 INFO   [63C9DA\\D3F2D2] Auto-routing stage completed: started with 212 unrouted nets, completed in 23.51 seconds, final score: 1000.00 (0 unrouted and 1 violation), using 22.08 total CPU seconds."
    printf '(session in\n  (routes)\n)\n' > "$out"
    ;;
esac
