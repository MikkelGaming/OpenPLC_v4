# GEN2 program switching regression (2026-11-30)

Branches: `codex/plc-program-switch` in OpenPLC and ESSTM_H7_M7.
No PLC ABI, IO address, project format, M4 or bootloader change is required.

## Causes and corrections

1. The supplied Agramkow image (`80a1ccf9db76d6550cf642c687ee6833`) overflowed
   the auxiliary BACKEND_TASK's 8 KiB stack. A hardware watchpoint observed a
   write to the M7 task-manager vector, explaining why SAFEOP could be reported
   while the PLC scan counter continued advancing. M7 now uses 16 KiB for the
   primary PLC task and each optional worker. A fill-pattern high-water mark
   alone is not a worst-case stack bound; large partially used frames can skip
   the pattern. The earlier primary-task measurement did not cover the worker.
2. During repeated replacement, legacy Modbus debug calls could execute a
   function pointer from flash while that flash was erased/programmed. The
   captured crash returned through `debugGetTraceList` with PC `0xfffffffe`.
   M7 now protects the loaded image across FC41..FC46 and returns Modbus
   exception 6 while loading. Entering OP invalidates readiness immediately;
   the new MD5 becomes readable after initialization. Initialized stopped
   programs remain readable. Normal IO requests and PLC scan scheduling retain
   their existing behavior. Flash errors propagate and replacement code is
   validated with cache invalidation before use.
3. The editor previously treated HTTP start/stop failures as warnings and
   announced success after TFTP, without checking activation. It now rejects
   failed control requests and verifies the transferred binary's project MD5
   through the existing Modbus client, with a bounded 20-second polling period.
   A failed activation raises an upload error, so debugger startup stops instead
   of opening another program-mismatch/upload cycle. There is no automatic
   retry, firmware update or generator reset.

`eurosonic-activation.ts` reads the project MD5 from header bytes 65..96, not
the binary payload checksum at 48..63. Legacy plcstop responses have an incorrect
Content-Length; control requests check the HTTP status and cancel the body.
This preserves compatibility with that firmware response while still rejecting
HTTP/transport failures. Hardware replacement safety requires the matching M7
correction; an editor update cannot repair a task manager already overwritten
by an undersized stack.

## Validation

- 29 Jest tests: activation, binary limits, Modbus client and actual uploader
  control flow. Covers delayed identity, persistent old identity, network/read
  errors, missing identity, STOP/START failure and no false success/retry.
- 11 runtime generator/native tests; M7 scheduler and IEC debugger protocol tests.
- Existing RETAIN/storage tests: 1,513 simulated interrupted writes, 1,504
  corrupted bytes, 81 recipe interruption points and real LittleFS operations.
- Production Electron main-process build and project TypeScript check with
  `--skipLibCheck` passed. Unrestricted TypeScript checking still reports
  existing dependency declaration conflicts in node_modules. Existing lint
  errors in compiler-module.ts also exist on the baseline; the new modules
  and tests pass ESLint.
- Real generator: three Agramkow→original pairs, each program additionally
  stopped/restarted. A stable scan counter in SAFEOP and advancing counter
  after restart were required. All transfers used `CompilerModule.handleUploadProgram`.
- Three-task timing fixture in normal and statement-debug builds. The normal
  fast counter advanced 501 scans over approximately 5 seconds. Breakpoint,
  step, continue and STOP while halted passed. Test fixtures have no outputs
  or RETAIN. This is bounded bench evidence, not an endurance/timing guarantee.
- Concurrent legacy debug polling across transfers: 1,965 successful responses,
  162 controlled busy responses, zero transport errors. The successful series
  required no generator reset.
- A changed image with an invalid payload checksum was not activated; the
  editor reported a bounded failure. Replacing it with the original image
  recovered without resetting the generator.
- All four Modbus/WebSocket→PLC→Modbus/WebSocket exchange combinations passed
  with UINT, overflow sum, BOOL, enable and acknowledgment. Test inputs restored.
- Inventory remained AO, DIO, AI, empty, empty, empty, empty (FC04, one type word
  per slot). Original test image `1387dd371239e0e39d8c4c0941c0697f` restored;
  LittleFS and physical PLC-flash readback both match its 59,136-byte backup
  exactly. Final state OP.
  M7 programming verification passed; the M4 region hash remained unchanged.

## Repeat acceptance

Use a bench controller and preserve its current image before testing. Build the
matching M7 and editor branches. Alternate normal and statement-debug images,
including a two-task heavy workload and a no-output three-task fixture, through
the normal upload path. Query legacy debug data throughout uploads: temporary
busy responses are expected; no request may jump into partially written flash.
Verify STOP by observing a stable scan counter, then restart and verify it advances.
Test STOP at an auxiliary-task breakpoint. Finally restore the saved image and
verify identity, IO inventory and data exchange. Do not use arbitrary storage
fixtures on a controller whose RETAIN checkpoints must be preserved.
