/** Where the command is put in the box. */
export declare const VMHOST_PATH = "/usr/local/bin/vmhost";
/**
 * The script. `connect` is the command that connects standard input and
 * output to port `port` of the box's host.
 */
export declare function vmhostScript(connect: string, port?: number): string;
