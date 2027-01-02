export type DiskWorkerRequest = {
    image: ArrayBuffer;
    size: number;
};
export type DiskWorkerAnswer = {
    ok: true;
    size: number;
    blocks: number;
} | {
    ok: false;
    error: string;
    touched: boolean;
};
