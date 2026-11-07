use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use hashline::{apply_patch_to_content, compute_snapshot_tag, parse_patch, HashlineOp};

enum StagedAction {
    Delete {
        path: PathBuf,
        display_path: String,
    },
    Write {
        dest_path: PathBuf,
        content: String,
        source_to_remove: Option<PathBuf>,
        new_tag: String,
        mode: Option<u32>,
    },
}

fn write_atomic(
    dest_path: &Path,
    content: &str,
    temp_counter: usize,
    mode: Option<u32>,
) -> io::Result<()> {
    let parent = dest_path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;

    let file_name = dest_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "hashline_edit".to_string());

    let temp_name = format!(".{}.tmp.{}.{}", file_name, process::id(), temp_counter);
    let temp_path = parent.join(temp_name);

    // Write to temporary file first
    fs::write(&temp_path, content)?;

    // Preserve original file permissions on Unix
    #[cfg(unix)]
    if let Some(m) = mode {
        let _ = fs::set_permissions(&temp_path, fs::Permissions::from_mode(m));
    }

    // Atomically rename into place
    if let Err(e) = fs::rename(&temp_path, dest_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(e);
    }

    Ok(())
}

fn canonicalize_path(p: &Path) -> PathBuf {
    if p.exists() {
        fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
    } else if let Some(parent) = p.parent() {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            canon_parent.join(p.file_name().unwrap_or_default())
        } else {
            p.to_path_buf()
        }
    } else {
        p.to_path_buf()
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        print_usage();
        process::exit(1);
    }

    match args[1].as_str() {
        "tag" => {
            if args.len() < 3 {
                eprintln!("Error: 'tag' requires a file path argument");
                process::exit(1);
            }
            let file_path = &args[2];
            match fs::read_to_string(file_path) {
                Ok(content) => {
                    println!("{}", compute_snapshot_tag(&content));
                }
                Err(e) => {
                    eprintln!("Error reading file {}: {}", file_path, e);
                    process::exit(1);
                }
            }
        }
        "apply" => {
            let mut patch_content = String::new();
            if args.len() >= 3 && args[2] == "--file" {
                if args.len() < 4 {
                    eprintln!("Error: --file requires a path");
                    process::exit(1);
                }
                patch_content = fs::read_to_string(&args[3]).unwrap_or_else(|e| {
                    eprintln!("Failed to read patch file: {}", e);
                    process::exit(1);
                });
            } else {
                io::stdin().read_to_string(&mut patch_content).unwrap_or_else(|e| {
                    eprintln!("Failed to read patch from stdin: {}", e);
                    process::exit(1);
                });
            }

            let patches = match parse_patch(&patch_content) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("Failed to parse patch: {}", e);
                    process::exit(1);
                }
            };

            // Phase 1: Pre-validation and preparation across ALL patches
            let mut seen_canonical: HashMap<PathBuf, String> = HashMap::new();
            let mut staged_actions: Vec<StagedAction> = Vec::new();

            for patch in &patches {
                let target_path = PathBuf::from(&patch.file_path);
                let canon = canonicalize_path(&target_path);

                // Multi-file alias collision check
                if let Some(existing) = seen_canonical.get(&canon) {
                    eprintln!(
                        "Duplicate target file in patch: '{}' aliases '{}'",
                        patch.file_path, existing
                    );
                    process::exit(1);
                }
                seen_canonical.insert(canon, patch.file_path.clone());

                let mut should_remove = false;
                let mut move_dest: Option<PathBuf> = None;

                for op in &patch.ops {
                    match op {
                        HashlineOp::RemoveFile => should_remove = true,
                        HashlineOp::MoveFile { dest } => {
                            move_dest = Some(PathBuf::from(dest));
                        }
                        _ => {}
                    }
                }

                if should_remove {
                    staged_actions.push(StagedAction::Delete {
                        path: target_path,
                        display_path: patch.file_path.clone(),
                    });
                    continue;
                }

                let mut original_mode: Option<u32> = None;

                let original_content = if target_path.exists() {
                    // Check symlink refusal
                    if let Ok(meta) = fs::symlink_metadata(&target_path) {
                        if meta.file_type().is_symlink() {
                            eprintln!("Refusing to edit symlink: {}", patch.file_path);
                            process::exit(1);
                        }
                        if !meta.file_type().is_file() {
                            eprintln!("Not a regular file: {}", patch.file_path);
                            process::exit(1);
                        }
                        #[cfg(unix)]
                        {
                            original_mode = Some(meta.permissions().mode() & 0o7777);
                        }
                    }

                    match fs::read_to_string(&target_path) {
                        Ok(c) => c,
                        Err(e) => {
                            eprintln!("Failed to read {}: {}", patch.file_path, e);
                            process::exit(1);
                        }
                    }
                } else {
                    String::new()
                };

                let updated_content = match apply_patch_to_content(&original_content, patch) {
                    Ok(c) => c,
                    Err(e) => {
                        eprintln!("Failed to apply patch to {}: {}", patch.file_path, e);
                        process::exit(1);
                    }
                };

                let (dest_path, source_to_remove) = if let Some(dest) = move_dest {
                    let source = if target_path.exists() && target_path != dest {
                        Some(target_path)
                    } else {
                        None
                    };
                    (dest, source)
                } else {
                    (target_path, None)
                };

                let new_tag = compute_snapshot_tag(&updated_content);
                staged_actions.push(StagedAction::Write {
                    dest_path,
                    content: updated_content,
                    source_to_remove,
                    new_tag,
                    mode: original_mode,
                });
            }

            // Phase 2: Atomic commit to disk
            for (idx, action) in staged_actions.into_iter().enumerate() {
                match action {
                    StagedAction::Delete { path, display_path } => {
                        if path.exists() {
                            if let Err(e) = fs::remove_file(&path) {
                                eprintln!("Failed to delete {}: {}", display_path, e);
                                process::exit(1);
                            }
                        }
                        println!("Deleted: {}", display_path);
                    }
                    StagedAction::Write {
                        dest_path,
                        content,
                        source_to_remove,
                        new_tag,
                        mode,
                    } => {
                        if let Err(e) = write_atomic(&dest_path, &content, idx, mode) {
                            eprintln!("Failed to write {}: {}", dest_path.display(), e);
                            process::exit(1);
                        }

                        if let Some(source) = source_to_remove {
                            let _ = fs::remove_file(source);
                        }

                        println!(
                            "Updated: {} (new tag: #{})",
                            dest_path.display(),
                            new_tag
                        );
                    }
                }
            }
        }
        "help" | "--help" | "-h" => {
            print_usage();
        }
        cmd => {
            eprintln!("Unknown command: {}", cmd);
            print_usage();
            process::exit(1);
        }
    }
}

fn print_usage() {
    println!("hashline - High performance hashline patch engine");
    println!("Usage:");
    println!("  hashline tag <file_path>           Compute 4-hex snapshot tag");
    println!("  hashline apply                     Apply patch from stdin");
    println!("  hashline apply --file <patch_file> Apply patch from file");
}
