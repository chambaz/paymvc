//! Writes `idl/paymvc.json` from the Codama attributes in the program source.

use std::{error::Error, fs, path::Path};

fn main() -> Result<(), Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let idl = codama::Codama::load(root.join("programs/paymvc"))?.get_json_idl()?;
    let value: serde_json::Value = serde_json::from_str(&idl)?;
    fs::create_dir_all(root.join("idl"))?;
    fs::write(
        root.join("idl/paymvc.json"),
        serde_json::to_string_pretty(&value)? + "\n",
    )?;
    Ok(())
}
