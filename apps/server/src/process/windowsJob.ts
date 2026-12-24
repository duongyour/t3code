import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32";
// AssignProcessToJobObject needs both rights; GetProcessTimes needs the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at 8, th32ParentProcessID at 32.
const PROCESS_ENTRY_SIZE = 568;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
// JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags is UINT32 LE at offset 16.
// oxlint-disable-next-line t3code/no-global-process-runtime -- Synchronous FFI struct size depends on host pointer width.
const EXTENDED_LIMIT_INFO_SIZE = process.arch === "ia32" ? 112 : 144;

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    ffi = loaded;
  }
  return ffi;
};

const call = (funcName: string, params: ReadonlyArray<bigint | number>, returnsHandle: boolean) => {
  const { DataType, load } = loadFfi();
  return load({
    library: KERNEL32,
    funcName,
    retType: returnsHandle ? DataType.BigInt : DataType.I32,
    paramsType: params.map((value) => (typeof value === "bigint" ? DataType.BigInt : DataType.U32)),
    paramsValue: [...params],
  }) as bigint | number;
};

/** Calls `funcName(handle, ...outs)` with each buffer as an out-parameter; returns what it wrote. */
const callWithBuffers = (funcName: string, handle: bigint, buffers: ReadonlyArray<Buffer>) => {
  const { DataType, arrayConstructor, createPointer, load, restorePointer, unwrapPointer } =
    loadFfi();
  const types = buffers.map((buffer) =>
    arrayConstructor({ type: DataType.U8Array, length: buffer.length }),
  );
  const pointers = createPointer({ paramsType: types, paramsValue: [...buffers] });
  const ok =
    load({
      library: KERNEL32,
      funcName,
      retType: DataType.I32,
      paramsType: [DataType.BigInt, ...buffers.map(() => DataType.External)],
      paramsValue: [handle, ...unwrapPointer(pointers)],
    }) !== 0;
  if (!ok) return undefined;
  const written = restorePointer({
    retType: types,
    paramsValue: pointers,
  }) as unknown as number[][];
  return written.map((bytes) => Buffer.from(bytes));
};

const openProcess = (pid: number) =>
  call(
    "OpenProcess",
    [PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
    true,
  ) as bigint;

/** Creation time as a FILETIME count; GetProcessTimes also writes exit, kernel and user times. */
const creationTime = (process: bigint) =>
  callWithBuffers(
    "GetProcessTimes",
    process,
    [0, 1, 2, 3].map(() => Buffer.alloc(8)),
  )?.[0]?.readBigUInt64LE(0);

const parentByPid = () => {
  const parents = new Map<number, number>();
  const snapshot = call("CreateToolhelp32Snapshot", [TH32CS_SNAPPROCESS, 0], true) as bigint;
  if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return parents;
  try {
    let next = "Process32FirstW";
    for (;;) {
      const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
      entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
      const read = callWithBuffers(next, snapshot, [entry])?.[0];
      if (read === undefined) return parents;
      parents.set(read.readUInt32LE(8), read.readUInt32LE(32));
      next = "Process32NextW";
    }
  } finally {
    call("CloseHandle", [snapshot], false);
  }
};

const assign = (job: bigint, process: bigint) =>
  call("AssignProcessToJobObject", [job, process], false) !== 0;

const enableKillOnJobClose = (job: bigint) => {
  const { DataType, load } = loadFfi();
  const info = Buffer.alloc(EXTENDED_LIMIT_INFO_SIZE);
  info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
  return (
    load({
      library: KERNEL32,
      funcName: "SetInformationJobObject",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32],
      paramsValue: [job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, info.length],
    }) !== 0
  );
};

// JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
const jobPids = (job: bigint) => {
  const { DataType, load } = loadFfi();
  let capacity = 64;
  while (capacity <= 65536) {
    const buffer = Buffer.alloc(8 + capacity * 8);
    const ok = load({
      library: KERNEL32,
      funcName: "QueryInformationJobObject",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U32, DataType.BigInt],
      paramsValue: [job, 3, buffer, buffer.length, 0n],
    });
    const assigned = buffer.readUInt32LE(0);
    const count = buffer.readUInt32LE(4);
    if (assigned > capacity) {
      capacity = assigned;
      continue;
    }
    if (ok === 0 || count > capacity) break;
    return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
  }
  return [];
};

/**
 * A launcher such as cmd.exe for a `.cmd` shim can start the real agent before it joins the job,
 * so its descendants that already run join too. Only processes created after the root count: a
 * process whose parent died keeps that parent's pid, which Windows reuses.
 */
const assignDescendants = (job: bigint, rootPid: number, rootCreated: bigint) => {
  const held = new Set([rootPid]);
  const seen = new Set([rootPid]);
  // Two bounded passes catch grandchildren spawned between the snapshot and AssignProcessToJobObject.
  for (let pass = 0; pass < 2; pass += 1) {
    const parents = parentByPid();
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, parent] of parents) {
        if (seen.has(pid) || !held.has(parent)) continue;
        const child = openProcess(pid);
        if (child === 0n) continue;
        try {
          const created = creationTime(child);
          if (created !== undefined && created < rootCreated) {
            seen.add(pid);
          } else if (created !== undefined) {
            if (assign(job, child)) {
              seen.add(pid);
              held.add(pid);
              grew = true;
            } else {
              // oxlint-disable-next-line effecttsgo/global-console -- Synchronous FFI helper outside Effect runtime.
              console.warn(
                `windowsJob: failed to assign descendant pid=${pid} (parent=${parent}) to job object`,
              );
            }
          }
        } finally {
          call("CloseHandle", [child], false);
        }
      }
    }
  }
};

/**
 * Puts a running process and what it has started so far in a new job object. What they start
 * later joins the job and stays in it after its launching shell exits, so ending the job also
 * ends background work no tree kill reaches. Undefined when the process could not be put in a job.
 */
export interface WindowsKillJob {
  readonly stop: () => void;
  /** Processes in the job now, or none once it has been stopped. */
  readonly pids: () => ReadonlyArray<number>;
}

export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  // PROCESSENTRY32W and JOBOBJECT_BASIC_PROCESS_ID_LIST offsets assume 64-bit Windows.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Synchronous FFI struct offsets require 64-bit pointer width.
  if (process.arch === "ia32") return undefined;
  let job = 0n;
  let ownershipTransferred = false;
  try {
    job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    if (!enableKillOnJobClose(job)) return undefined;
    const target = openProcess(pid);
    if (target === 0n) return undefined;
    let assigned = false;
    let created: bigint | undefined;
    try {
      assigned = assign(job, target);
      created = assigned ? creationTime(target) : undefined;
    } finally {
      call("CloseHandle", [target], false);
    }
    if (!assigned) return undefined;
    if (created !== undefined) {
      try {
        assignDescendants(job, pid, created);
      } catch {}
    }
    const ownedJob = job;
    ownershipTransferred = true;
    let ended = false;
    const stop = () => {
      if (ended) return;
      ended = true;
      try {
        call("TerminateJobObject", [ownedJob, 1], false);
      } catch {
      } finally {
        try {
          call("CloseHandle", [ownedJob], false);
        } catch {}
      }
    };
    return { stop, pids: () => (ended ? [] : jobPids(ownedJob)) };
  } catch {
    return undefined;
  } finally {
    if (job !== 0n && !ownershipTransferred) {
      try {
        call("CloseHandle", [job], false);
      } catch {}
    }
  }
}
