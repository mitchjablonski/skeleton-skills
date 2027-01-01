import re, subprocess
T="lib/strict-launcher-approval-table.py"; B="lib/strict-launcher-browser.py"
M=[("control",T,"",""),
("seat not checked early",T,'"preflight": _seat_first(preflight, seat)','"preflight": preflight'),
("another seat later",T,'_make_window_adapter(phrase, seat)','_make_window_adapter(phrase)'),
("seat code lost",T,'"code": code} if code else preflight(context)','"code": "step-failed"} if code else preflight(context)'),
("memory not checked early",T,'"directories": _then_in_memory(directories)','"directories": directories'),
("any folder is memory",B,'        return _on_tmpfs(folder)','        return True'),
("later seat check gone",B,'        if seat and (code := seat.check()):\n            return refuse(code)\n        scope','        scope')]
for name,f,a,b in M:
    s=open(f).read()
    if a: assert s.count(a)==1,(name,s.count(a)); open(f,"w").write(s.replace(a,b))
    r=subprocess.run(["node","--test","--test-name-pattern","no display|a display that changed","test/strict-launcher-approval-rehearsal.test.mjs"],capture_output=True,text=True)
    print(name,"| exit",r.returncode,"|",[x[:30] for x in re.findall(r"^not ok \d+ - (.*)$",r.stdout,re.M)],re.findall(r"(AssertionError: .{0,400})",r.stdout)[:1],flush=True)
    open(f,"w").write(s)
