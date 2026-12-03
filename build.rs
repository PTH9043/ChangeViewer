// Embeds plain version metadata into the Windows executable (no packing, no obfuscation).
fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set("ProductName", "ChangeViewer")
            .set("FileDescription", "ChangeViewer - local repository structure and change viewer")
            .set("OriginalFilename", "changeviewer.exe")
            .set("LegalCopyright", "MIT License, (c) 2026 PTH9043");
        if let Err(e) = res.compile() {
            println!("cargo:warning=version resource not embedded: {e}");
        }
    }
}
