import os, runpy, subprocess, sys, tempfile, time
b = runpy.run_path(sys.argv[1] + "/lib/strict-launcher-browser.py"); pause = sys.argv[2]
b["_forget"].__globals__["_EMPTY_SECONDS"] = 5
code = """
import os, sys, time
os.chdir(sys.argv[1] + "/data/Default")
print(flush=True)
while True:
    for path in ("History", sys.argv[1] + "/data/Default/History", sys.argv[1] + "/History"):
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            open(path, "w").close()
        except OSError:
            pass
    PAUSE
""".replace("PAUSE", "time.sleep(%s)" % pause if pause != "0" else "pass")
took, bad, end = [], 0, time.monotonic() + 75
while time.monotonic() < end and len(took) < 4000:
    own = tempfile.mkdtemp(dir=sys.argv[3], prefix="skc-forget-"); os.makedirs(own + "/data/Default")
    w = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", code, own], stdout=subprocess.PIPE)
    try:
        w.stdout.readline(); folder = b["_open_root"](own); t = time.monotonic()
        ok = b["_forget"](folder)
        if ok is not True:
            bad += 1
            looks = []
            for _ in range(40):
                looks.append([(d.replace(own, ""), oct(os.stat(d).st_mode & 0o777), f) for d, _n, f in os.walk(own)]); time.sleep(0.005)
            print("GAVE UP", sys.version.split()[0], "writer", w.poll(), "distinct", len({str(x) for x in looks}), "first", looks[0], "last", looks[-1], flush=True)
        took.append(time.monotonic() - t); os.close(folder)
    finally:
        w.kill(); w.wait(); os.chmod(own, 0o700)
        import shutil; shutil.rmtree(own)
took.sort(); print("pause", pause, "runs", len(took), "gave up", bad, "median %.3f p95 %.3f max %.3f" % (took[len(took)//2], took[int(len(took)*.95)], took[-1]), flush=True)
