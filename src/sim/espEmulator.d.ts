// Ambient TypeScript declarations for vendored Espressif esp-emulator v1.6.0 (WASM + protobuf bindings).

declare module '*esp_emulator/esp_emu.js' {
  export class WasmEmulator {
    constructor(chip: string);
    free(): void;
    has_default_rom(): boolean;
    load_default_rom(): void;
    load_rom_elf(data: Uint8Array): void;
    load_firmware(data: Uint8Array): void;
    load_app_elf(data: Uint8Array): void;
    set_console(mode: string): void;
    set_psram_size(bytes: number): void;
    psram_size(): number;
    set_panic_intercept(on: boolean): void;
    set_en(high: boolean): void;
    en_held(): boolean;
    run_batch(count: number): string;
    run_until(cycles: number): string;
    cycles(): number;
    cycles_per_us(): number;
    emulated_us(): number;
    needs_restart(): boolean;
    restart(): void;
    faulted(): boolean;
    fault_report(): string;
    uart_input(data: Uint8Array): void;
    gpio_set_input(pin: number, high: boolean): void;
    gpio_state(): Uint32Array;
    read_memory(addr: number, len: number): Uint8Array;
    cosim_attach(quantum_us: number): void;
    cosim_push_inbound(peer: string, data: Uint8Array): void;
    cosim_take_outbound(): Uint8Array | undefined;
    cosim_service(): void;
    cosim_awaiting_device(): boolean;
    cosim_awaited(): string;
    cosim_has_consumer(): boolean;
    cosim_unplug(peer: string): void;
  }

  export function initSync(module: { module: BufferSource | WebAssembly.Module } | BufferSource | WebAssembly.Module): unknown;
  export default function init(module_or_path?: string | URL | Request | Response | BufferSource | WebAssembly.Module): Promise<unknown>;
}

declare module '*esp_emulator/esp_cosim_pb.js' {
  const pb: {
    esp_cosim: {
      v1: {
        ProtoVersion: { PROTO_VERSION_UNSPECIFIED: number; PROTO_VERSION_CURRENT: number };
        BusOp: { BUS_OP_UNSPECIFIED: number; BUS_OP_I2C: number; BUS_OP_SPI: number; BUS_OP_SDIO: number };
        EmulatorMessage: {
          create(props?: Record<string, unknown>): any;
          encode(msg: any): { finish(): Uint8Array };
          decode(buf: Uint8Array): any;
        };
        [key: string]: any;
      };
    };
  };
  export default pb;
}
