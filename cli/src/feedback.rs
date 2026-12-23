use std::io::IsTerminal;
use std::sync::atomic::{AtomicBool, Ordering};

static CURSOR_HIDDEN: AtomicBool = AtomicBool::new(false);

pub struct CursorGuard;

impl Drop for CursorGuard {
    fn drop(&mut self) {
        show_cursor();
    }
}

pub fn show_cursor() {
    if CURSOR_HIDDEN.swap(false, Ordering::Relaxed) {
        let _ = console::Term::stderr().show_cursor();
    }
}

pub fn hide_cursor() {
    let terminal = console::Term::stderr();
    if terminal.is_term() && terminal.hide_cursor().is_ok() {
        CURSOR_HIDDEN.store(true, Ordering::Relaxed);
    }
}

pub fn preview(value: &str) -> String {
    let mut chars = value.chars().map(|character| {
        if character.is_control() {
            ' '
        } else {
            character
        }
    });
    let mut preview: String = chars.by_ref().take(100).collect();
    if chars.next().is_some() {
        preview.push('…');
    }
    preview
}

pub fn note(message: &str) {
    if !std::io::stderr().is_terminal() {
        return;
    }
    if std::env::var_os("NO_COLOR").is_some()
        || std::env::var("TERM").is_ok_and(|term| term == "dumb")
    {
        eprintln!("{message}");
    } else {
        eprintln!("\x1b[90m{message}\x1b[0m");
    }
}
