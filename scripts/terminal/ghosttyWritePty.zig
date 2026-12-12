extern "env" fn t3_write_pty(terminal: u32, userdata: u32, data: u32, len: u32) void;

export fn ghostty_write_pty(terminal: u32, userdata: u32, data: u32, len: u32) void {
    t3_write_pty(terminal, userdata, data, len);
}

extern "env" fn terminal_size(userdata: u32, result: u32) bool;

export fn ghostty_size(_: u32, userdata: u32, result: u32) bool {
    return terminal_size(userdata, result);
}
