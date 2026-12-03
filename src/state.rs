use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

use tower_lsp::lsp_types::{self as lsp, TextDocumentContentChangeEvent, Url};
use tree_sitter::{InputEdit, Node, Point, Tree};

use crate::config::Config;
use crate::project::{self, Project};
use crate::symbols::{self, FileSymbols};
use crate::syntax;
use crate::text::{Encoding, LineIndex};

const MAX_WORKSPACE_FILES: usize = 3000;
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
const FILE_LIST_TTL: Duration = Duration::from_secs(5);

/// A parsed Dafny file: either an open editor buffer or a file read from disk.
pub struct FileData {
    pub uri: Url,
    pub path: Option<PathBuf>,
    pub version: Option<i32>,
    pub text: String,
    pub index: LineIndex,
    /// Tree used for analysis. When the text has syntax errors this may be a
    /// parse of the text with the edited lines blanked out (see `repair`).
    pub tree: Tree,
    /// Parse of the actual text, kept for incremental reparsing.
    pub raw_tree: Tree,
    pub syms: FileSymbols,
    pub mtime: Option<SystemTime>,
    /// Lines blanked to build `tree`, empty when `tree` parses the actual text.
    pub dirty: Vec<usize>,
}

impl FileData {
    pub fn new(uri: Url, version: Option<i32>, text: String, old_tree: Option<&Tree>, mtime: Option<SystemTime>) -> Self {
        let path = uri.to_file_path().ok().map(|p| normalize(&p));
        let raw_tree = syntax::parse(&text, old_tree);
        let syms = symbols::extract(raw_tree.root_node(), &text);
        FileData { uri, path, version, index: LineIndex::new(&text), text, tree: raw_tree.clone(), raw_tree, syms, mtime, dirty: Vec::new() }
    }

    pub fn root(&self) -> Node<'_> {
        self.tree.root_node()
    }

    pub fn has_syntax_errors(&self) -> bool {
        self.raw_tree.root_node().has_error()
    }

    /// Uses `tree` for analysis if it parses cleanly. Returns false otherwise.
    fn adopt(&mut self, tree: Tree) -> bool {
        if tree.root_node().has_error() {
            return false;
        }
        self.syms = symbols::extract(tree.root_node(), &self.text);
        self.tree = tree;
        true
    }

    /// While the user types, the text usually has a syntax error on the lines
    /// being edited, and tree-sitter's recovery can wrap a whole module in an
    /// ERROR node. This blanks the lines that differ from the last version
    /// that parsed cleanly (keeping byte offsets) and analyses that instead.
    /// Returns false when blanking the changed lines does not parse cleanly either.
    pub fn repair(&mut self, last_good: &FileData) -> bool {
        if !self.has_syntax_errors() {
            return true;
        }
        let Some(lines) = changed_lines(&last_good.text, &self.text) else { return false };
        let blanked = blank_lines(&self.text, &self.index, &lines);
        let ok = self.adopt(self.reparse(&blanked));
        if ok {
            self.dirty = lines;
        }
        ok
    }

    /// Parses `text`, which differs from this file's text only by bytes
    /// overwritten in place, reusing the parse of the actual text.
    fn reparse(&self, text: &str) -> Tree {
        let (old, new) = (self.text.as_bytes(), text.as_bytes());
        let Some(start) = old.iter().zip(new).position(|(a, b)| a != b) else {
            return self.raw_tree.clone();
        };
        let tail = old.iter().rev().zip(new.iter().rev()).position(|(a, b)| a != b).unwrap_or(0);
        let end = old.len() - tail;
        let (start_position, end_position) = (self.index.point(start), self.index.point(end));
        let mut tree = self.raw_tree.clone();
        tree.edit(&InputEdit {
            start_byte: start,
            old_end_byte: end,
            new_end_byte: end,
            start_position,
            old_end_position: end_position,
            new_end_position: end_position,
        });
        syntax::parse(text, Some(&tree))
    }

    /// The module-level declaration around `offset`, when the analysis tree parsed cleanly.
    fn declaration_around(&self, offset: usize) -> Option<Range<usize>> {
        if self.tree.root_node().has_error() {
            return None;
        }
        syntax::ancestors(syntax::node_at(self.tree.root_node(), offset))
            .take_while(|n| !matches!(n.kind(), "module_body" | "source_file"))
            .last()
            .map(|n| n.byte_range())
    }

    /// First line of the statement that holds `line`, going up until a line that
    /// ends with `;`, `{` or `}`, or is blank or a comment.
    fn statement_start(&self, line: usize) -> usize {
        let mut first = line;
        while first > 0 {
            let start = self.index.line_start(first - 1);
            let prev = self.text[start..self.index.line_end(&self.text, first - 1)].trim();
            if prev.is_empty() || prev.starts_with("//") || prev.ends_with([';', '{', '}']) {
                break;
            }
            first -= 1;
        }
        first
    }

    /// A copy of this file analysed as if the line holding `offset` were
    /// finished, for completion on a half-typed line. Lines blanked by `repair`
    /// stay blanked, except those in the statement around the cursor, which may
    /// bind what it uses, as in `forall x | x in S ::` then `x.`.
    /// With `access`, the name or member access being typed, it first tries to
    /// make the text parse while keeping the receiver and the binders before
    /// it in the tree (see `access_variants`). Otherwise it blanks the line,
    /// and then every line blanked by `repair`.
    pub fn typing_view(&self, offset: usize, access: Option<Access>) -> Option<FileData> {
        if !self.has_syntax_errors() {
            return None;
        }
        let line = self.index.line_of(offset);
        let mut first = self.statement_start(line);
        while first > 0 && self.dirty.contains(&(first - 1)) {
            first -= 1;
        }
        if let Some(a) = access {
            first = first.min(self.index.line_of(a.start));
        }
        let others: Vec<usize> = self.dirty.iter().copied().filter(|l| *l < first || *l > line).collect();
        let base = blank_lines(&self.text, &self.index, &others).into_bytes();
        let mut attempts = Vec::new();
        if let Some(acc) = access.filter(|a| a.start <= a.dot && a.dot <= offset) {
            let block = self.index.line_start(first);
            for variant in access_variants(&base, block, acc, offset) {
                attempts.push((variant, others.clone()));
            }
        }
        let mut whole = others.clone();
        whole.push(line);
        attempts.push((blank_lines(&self.text, &self.index, &whole).into_bytes(), whole));
        let mut all = self.dirty.clone();
        if !all.contains(&line) {
            all.push(line);
        }
        attempts.push((blank_lines(&self.text, &self.index, &all).into_bytes(), all));
        // Failed parses are the slow part: error recovery runs far past the
        // mistake. Parsing only the declaration around the cursor rejects them cheaply.
        let decl = self.declaration_around(offset);
        for (bytes, dirty) in attempts {
            let rejected = decl.as_ref().and_then(|r| std::str::from_utf8(&bytes[r.clone()]).ok()).is_some_and(|d| syntax::parse(d, None).root_node().has_error());
            if rejected {
                continue;
            }
            let text = String::from_utf8(bytes).expect("only ASCII bytes were written");
            let tree = self.reparse(&text);
            if tree.root_node().has_error() {
                continue;
            }
            let mut copy = FileData {
                uri: self.uri.clone(),
                path: self.path.clone(),
                version: self.version,
                text: self.text.clone(),
                index: self.index.clone(),
                tree: self.tree.clone(),
                raw_tree: self.raw_tree.clone(),
                syms: self.syms.clone(),
                mtime: self.mtime,
                dirty,
            };
            copy.adopt(tree);
            return Some(copy);
        }
        None
    }

    pub fn pos(&self, offset: usize, enc: Encoding) -> lsp::Position {
        self.index.position(&self.text, offset, enc)
    }

    pub fn range(&self, r: &Range<usize>, enc: Encoding) -> lsp::Range {
        lsp::Range::new(self.pos(r.start, enc), self.pos(r.end, enc))
    }

    pub fn offset(&self, pos: lsp::Position, enc: Encoding) -> usize {
        self.index.offset(&self.text, pos, enc)
    }

    pub fn dir(&self) -> Option<&Path> {
        self.path.as_deref().and_then(Path::parent)
    }
}

/// Lines of `new` that are not in `old`: edited or inserted lines, found with
/// a line diff so that unchanged lines between two edits are left alone. None
/// when there is no such line or most of the file changed.
fn changed_lines(old: &str, new: &str) -> Option<Vec<usize>> {
    let old_lines: Vec<&str> = old.split('\n').collect();
    let new_lines: Vec<&str> = new.split('\n').collect();
    let prefix = old_lines.iter().zip(&new_lines).take_while(|(a, b)| a == b).count();
    let max_suffix = old_lines.len().min(new_lines.len()) - prefix;
    let suffix = old_lines
        .iter()
        .rev()
        .zip(new_lines.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a == b)
        .count();
    let limit = new_lines.len().max(20) / 2;
    let inserted = inserted_lines(
        &old_lines[prefix..old_lines.len() - suffix],
        &new_lines[prefix..new_lines.len() - suffix],
        limit,
    )?;
    if inserted.is_empty() || inserted.len() > limit {
        return None;
    }
    Some(inserted.into_iter().map(|l| l + prefix).collect())
}

/// Indexes of the lines of `b` that a shortest edit script from `a` inserts
/// (Myers' diff). None when the script needs more than `max_d` edits.
fn inserted_lines(a: &[&str], b: &[&str], max_d: usize) -> Option<Vec<usize>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let off = max_d as isize + 1;
    // v[k + off] is the furthest x reached on diagonal k = x - y.
    let mut v = vec![0isize; 2 * max_d + 3];
    let mut trace = Vec::new();
    for d in 0..=max_d as isize {
        trace.push(v.clone());
        for k in (-d..=d).step_by(2) {
            let i = (k + off) as usize;
            let mut x = if k == -d || (k != d && v[i - 1] < v[i + 1]) { v[i + 1] } else { v[i - 1] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[i] = x;
            if x >= n && y >= m {
                return Some(backtrack(&trace, off, n, m));
            }
        }
    }
    None
}

fn backtrack(trace: &[Vec<isize>], off: isize, n: isize, m: isize) -> Vec<usize> {
    let mut inserted = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (0..trace.len() as isize).rev() {
        let v = &trace[d as usize];
        let k = x - y;
        let i = (k + off) as usize;
        let prev_k = if k == -d || (k != d && v[i - 1] < v[i + 1]) { k + 1 } else { k - 1 };
        let prev_x = v[(prev_k + off) as usize];
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
        }
        // A step down from (prev_x, prev_y) inserts line prev_y of `b`.
        if d > 0 && x == prev_x {
            inserted.push(prev_y as usize);
        }
        x = prev_x;
        y = prev_y;
    }
    inserted.reverse();
    inserted
}

/// Replaces every byte on the given lines with a space, keeping line breaks and offsets.
fn blank_lines(text: &str, index: &LineIndex, lines: &[usize]) -> String {
    let mut bytes = text.as_bytes().to_vec();
    for &line in lines {
        if line >= index.line_count() {
            continue;
        }
        let start = index.line_start(line);
        let end = index.line_end(text, line);
        bytes[start..end].fill(b' ');
    }
    String::from_utf8(bytes).expect("only ASCII spaces were written")
}

/// What is being typed at the cursor: a member access `recv.fo|`, a datatype
/// update `recv.(a := 1, |`, or a name, for which `dot` is the cursor.
#[derive(Clone, Copy, Debug)]
pub struct Access {
    /// Where the receiver or the name starts.
    pub start: usize,
    /// The `.` after the receiver. Everything from here to the cursor is unfinished.
    pub dot: usize,
}

/// Overwrites `range` with spaces, keeping line breaks.
fn blank_range(bytes: &mut [u8], range: Range<usize>) {
    for b in &mut bytes[range] {
        if *b != b'\n' {
            *b = b' ';
        }
    }
}

/// Ways to make a half-typed access parse without moving any byte, most faithful
/// first. Each removes the part from the `.` to the cursor and puts a closing
/// character at the `.`. `block` is where the unfinished statement starts.
/// - As typed, for `case Some(b) => b.`.
/// - Without brackets still open before the receiver or closers right after
///   the cursor: that changes how the statement groups, not what is in scope.
/// - In an open update, `x == x.(f := y.`, without the update: `x == x&&     y`.
/// - In a quantifier range, `forall x | x in S && x.`, each of the above with
///   `::` written over the operator before the receiver, making it the
///   quantifier's body: `forall x | x in S :: x`.
fn access_variants(base: &[u8], block: usize, acc: Access, offset: usize) -> Vec<Vec<u8>> {
    // A cursor inside a word removes the rest of the word too.
    let mut end = offset;
    while acc.dot < offset && end < base.len() && (base[end].is_ascii_alphanumeric() || matches!(base[end], b'_' | b'\'' | b'?')) {
        end += 1;
    }
    let mut removed = base.to_vec();
    blank_range(&mut removed, acc.dot..end);
    let open = open_brackets(&removed[block..acc.start]);
    let mut unclosed = removed.clone();
    for i in &open {
        unclosed[block + i] = b' ';
    }
    // The closers an editor inserted after the cursor go with their openers.
    let mut after = end;
    while after < unclosed.len() && matches!(unclosed[after], b')' | b']' | b'}' | b' ') {
        if unclosed[after] != b' ' {
            unclosed[after] = b' ';
        }
        after += 1;
    }
    let mut shapes = vec![removed.clone(), unclosed.clone()];
    let update = open.iter().map(|i| block + i).find(|&i| i > block && removed[i - 1] == b'.');
    if let Some(open_paren) = update {
        let mut cleared = unclosed.clone();
        blank_range(&mut cleared, open_paren - 1..acc.start);
        cleared[open_paren - 1..=open_paren].copy_from_slice(b"&&");
        shapes.push(cleared);
    }
    for shape in shapes.clone() {
        if let Some(op) = operator_before(&shape[block..acc.start]).map(|i| block + i) {
            let mut body = shape;
            blank_range(&mut body, op..acc.start);
            body[op..op + 2].copy_from_slice(b"::");
            shapes.push(body);
        }
    }
    let mut out: Vec<Vec<u8>> = Vec::new();
    for shape in shapes {
        let fillers: &[u8] = if acc.dot < offset { b" ;)" } else { b" " };
        for &filler in fillers {
            let mut bytes = shape.clone();
            if acc.dot < offset {
                bytes[acc.dot] = filler;
            }
            if !out.contains(&bytes) {
                out.push(bytes);
            }
        }
    }
    out
}

/// Start of the operators that end `prefix`, as `&& !` in `x in S && !`, when
/// they and the space after them leave room to write `::`.
fn operator_before(prefix: &[u8]) -> Option<usize> {
    let mut i = prefix.len();
    let mut found = None;
    loop {
        while i > 0 && prefix[i - 1].is_ascii_whitespace() {
            i -= 1;
        }
        let end = i;
        while i > 0 && b"&|=<>!+-*/%".contains(&prefix[i - 1]) {
            i -= 1;
        }
        // `:=` is an assignment, and `::` already introduces a body.
        if i == end || (i > 0 && prefix[i - 1] == b':') {
            break;
        }
        found = Some(i);
    }
    found.filter(|&start| prefix.len() - start >= 2 && prefix[start + 1] != b'\n')
}

/// Positions in `text` of the brackets that are opened and not closed. A `|`
/// counts when it opens a cardinality, `|s|`, which has no space after it. The
/// one in `forall x | P` has spaces around it.
fn open_brackets(text: &[u8]) -> Vec<usize> {
    let mut stack: Vec<usize> = Vec::new();
    for (i, &b) in text.iter().enumerate() {
        match b {
            b'(' | b'[' | b'{' => stack.push(i),
            b')' | b']' | b'}' => {
                stack.pop();
            }
            b'|' if text.get(i + 1) != Some(&b'|') && (i == 0 || text[i - 1] != b'|') => {
                let space_before = i == 0 || text[i - 1].is_ascii_whitespace();
                let space_after = text.get(i + 1).map_or(true, |n| n.is_ascii_whitespace());
                match stack.last() {
                    Some(&top) if text[top] == b'|' && !space_before => {
                        stack.pop();
                    }
                    _ if !space_after => stack.push(i),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    stack
}

/// How many runs of clean versions `State` remembers per document.
const MAX_GOOD_RUNS: usize = 4;

/// Recent versions of a document that parsed cleanly, oldest first: the last
/// version of each run of consecutive clean versions. Typing through clean
/// states extends a run, so a run of keystrokes does not push older runs out.
#[derive(Default)]
struct GoodVersions {
    runs: Vec<Arc<FileData>>,
    /// The latest version stored was clean, so the next clean one replaces it.
    in_run: bool,
}

/// Where an edit happened, in lines of the text before the edit.
#[derive(Clone, Debug)]
pub struct EditSpan {
    pub old_bytes: Range<usize>,
    pub start_line: u32,
    pub old_end_line: u32,
    pub new_end_line: u32,
}

impl EditSpan {
    pub fn line_delta(&self) -> i64 {
        self.new_end_line as i64 - self.old_end_line as i64
    }
}

fn point_after(start: Point, inserted: &str) -> Point {
    match inserted.rfind('\n') {
        Some(last) => Point::new(start.row + inserted.matches('\n').count(), inserted.len() - last - 1),
        None => Point::new(start.row, start.column + inserted.len()),
    }
}

/// Applies LSP content changes to a document and reparses it incrementally.
pub fn apply_changes(
    old: &FileData,
    changes: &[TextDocumentContentChangeEvent],
    version: i32,
    enc: Encoding,
) -> (FileData, Vec<EditSpan>) {
    let mut text = old.text.clone();
    let mut tree = Some(old.raw_tree.clone());
    let mut spans = Vec::new();
    for change in changes {
        match change.range {
            Some(range) => {
                let index = LineIndex::new(&text);
                let start = index.offset(&text, range.start, enc);
                let end = index.offset(&text, range.end, enc).max(start);
                let start_position = index.point(start);
                let old_end_position = index.point(end);
                let new_end_position = point_after(start_position, &change.text);
                text.replace_range(start..end, &change.text);
                if let Some(tree) = tree.as_mut() {
                    tree.edit(&InputEdit {
                        start_byte: start,
                        old_end_byte: end,
                        new_end_byte: start + change.text.len(),
                        start_position,
                        old_end_position,
                        new_end_position,
                    });
                }
                spans.push(EditSpan {
                    old_bytes: start..end,
                    start_line: start_position.row as u32,
                    old_end_line: old_end_position.row as u32,
                    new_end_line: new_end_position.row as u32,
                });
            }
            None => {
                let old_lines = LineIndex::new(&text).line_count() as u32;
                spans.push(EditSpan {
                    old_bytes: 0..text.len(),
                    start_line: 0,
                    old_end_line: old_lines,
                    new_end_line: LineIndex::new(&change.text).line_count() as u32,
                });
                text = change.text.clone();
                tree = None;
            }
        }
    }
    (FileData::new(old.uri.clone(), Some(version), text, tree.as_ref(), None), spans)
}

/// Removes `.` and `..` components without touching the file system.
pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

pub struct State {
    docs: RwLock<HashMap<Url, Arc<FileData>>>,
    disk: Mutex<HashMap<PathBuf, Arc<FileData>>>,
    roots: RwLock<Vec<PathBuf>>,
    file_list: Mutex<Option<(Instant, Arc<Vec<PathBuf>>)>>,
    project_files: Mutex<HashMap<PathBuf, (Instant, Option<PathBuf>)>>,
    projects: Mutex<HashMap<PathBuf, (Option<SystemTime>, Option<Arc<Project>>)>>,
    /// Newest version of each open document that parsed without syntax errors.
    last_good: Mutex<HashMap<Url, GoodVersions>>,
    pub encoding: RwLock<Encoding>,
    pub config: RwLock<Config>,
}

impl Default for State {
    fn default() -> Self {
        State {
            docs: RwLock::new(HashMap::new()),
            disk: Mutex::new(HashMap::new()),
            roots: RwLock::new(Vec::new()),
            file_list: Mutex::new(None),
            project_files: Mutex::new(HashMap::new()),
            projects: Mutex::new(HashMap::new()),
            last_good: Mutex::new(HashMap::new()),
            encoding: RwLock::new(Encoding::Utf16),
            config: RwLock::new(Config::default()),
        }
    }
}

impl State {
    pub fn encoding(&self) -> Encoding {
        *self.encoding.read().unwrap()
    }

    pub fn config(&self) -> Config {
        self.config.read().unwrap().clone()
    }

    pub fn set_roots(&self, roots: Vec<PathBuf>) {
        *self.roots.write().unwrap() = roots.iter().map(|r| normalize(r)).collect();
        self.invalidate_file_list();
    }

    pub fn doc(&self, uri: &Url) -> Option<Arc<FileData>> {
        self.docs.read().unwrap().get(uri).cloned()
    }

    /// Stores an open document, repairing its analysis tree if it has syntax errors.
    pub fn put_doc(&self, mut doc: FileData) -> Arc<FileData> {
        let mut last_good = self.last_good.lock().unwrap();
        let good = last_good.entry(doc.uri.clone()).or_default();
        // Newest first. An older version helps when a half-typed edit happened
        // to parse, e.g. a lemma body read as the expression of an unfinished
        // `requires`, and the newest clean version is that misreading.
        for g in good.runs.iter().rev() {
            if doc.repair(g) {
                break;
            }
        }
        let doc = Arc::new(doc);
        if doc.has_syntax_errors() {
            good.in_run = false;
        } else {
            if good.in_run {
                good.runs.pop();
            }
            good.runs.push(doc.clone());
            if good.runs.len() > MAX_GOOD_RUNS {
                good.runs.remove(0);
            }
            good.in_run = true;
        }
        self.docs.write().unwrap().insert(doc.uri.clone(), doc.clone());
        doc
    }

    pub fn remove_doc(&self, uri: &Url) {
        self.docs.write().unwrap().remove(uri);
        self.last_good.lock().unwrap().remove(uri);
    }

    pub fn open_docs(&self) -> Vec<Arc<FileData>> {
        self.docs.read().unwrap().values().cloned().collect()
    }

    pub fn invalidate_path(&self, path: &Path) {
        self.disk.lock().unwrap().remove(&normalize(path));
    }

    pub fn invalidate_file_list(&self) {
        *self.file_list.lock().unwrap() = None;
        self.project_files.lock().unwrap().clear();
    }

    /// The open buffer for `path` if there is one, otherwise the file on disk.
    pub fn file_by_path(&self, path: &Path) -> Option<Arc<FileData>> {
        let path = normalize(path);
        if let Some(doc) = self.docs.read().unwrap().values().find(|d| d.path.as_deref() == Some(path.as_path())) {
            return Some(doc.clone());
        }
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
            return None;
        }
        let mtime = meta.modified().ok();
        if let Some(cached) = self.disk.lock().unwrap().get(&path) {
            if cached.mtime == mtime {
                return Some(cached.clone());
            }
        }
        let bytes = std::fs::read(&path).ok()?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let uri = Url::from_file_path(&path).ok()?;
        let file = Arc::new(FileData::new(uri, None, text, None, mtime));
        self.disk.lock().unwrap().insert(path, file.clone());
        Some(file)
    }

    /// Paths of all .dfy files under the workspace roots, cached for a few seconds.
    pub fn workspace_paths(&self) -> Arc<Vec<PathBuf>> {
        if let Some((at, list)) = self.file_list.lock().unwrap().as_ref() {
            if at.elapsed() < FILE_LIST_TTL {
                return list.clone();
            }
        }
        let mut roots = self.roots.read().unwrap().clone();
        let mut shallow = false;
        if roots.is_empty() {
            roots = self.open_docs().iter().filter_map(|d| d.dir().map(Path::to_path_buf)).collect();
            roots.sort();
            roots.dedup();
            shallow = true;
        }
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let mut paths = Vec::new();
        'roots: for root in roots {
            // Walking a home directory or the file system root would take far too long.
            let too_broad = root.parent().is_none() || Some(&root) == home.as_ref();
            let mut builder = ignore::WalkBuilder::new(&root);
            if shallow || too_broad {
                builder.max_depth(Some(1));
            }
            for entry in builder.build().flatten() {
                if entry.path().extension().and_then(|e| e.to_str()) == Some("dfy") {
                    paths.push(normalize(entry.path()));
                    if paths.len() >= MAX_WORKSPACE_FILES {
                        break 'roots;
                    }
                }
            }
        }
        paths.sort();
        paths.dedup();
        let list = Arc::new(paths);
        *self.file_list.lock().unwrap() = Some((Instant::now(), list.clone()));
        list
    }

    /// Every known file: open buffers plus the workspace files on disk.
    pub fn all_files(&self) -> Vec<Arc<FileData>> {
        let mut out = self.open_docs();
        let mut seen: HashSet<PathBuf> = out.iter().filter_map(|d| d.path.clone()).collect();
        for path in self.workspace_paths().iter() {
            if seen.insert(path.clone()) {
                if let Some(f) = self.file_by_path(path) {
                    out.push(f);
                }
            }
        }
        out
    }

    /// Files whose top-level declarations are visible from `file`: its includes
    /// (transitively) and the other members of its dfyconfig.toml project.
    pub fn scope_files(&self, file: &Arc<FileData>) -> Vec<Arc<FileData>> {
        let mut seen: HashSet<Url> = HashSet::from([file.uri.clone()]);
        let mut out = Vec::new();
        let mut queue = vec![file.clone()];
        if let Some(proj) = file.path.as_deref().and_then(|p| self.project_for(p)) {
            for p in &proj.files {
                if let Some(f) = self.file_by_path(p) {
                    if seen.insert(f.uri.clone()) {
                        out.push(f.clone());
                        queue.push(f);
                    }
                }
            }
        }
        while let Some(f) = queue.pop() {
            let Some(dir) = f.dir().map(Path::to_path_buf) else { continue };
            for inc in &f.syms.includes {
                if let Some(target) = self.file_by_path(&dir.join(&inc.path)) {
                    if seen.insert(target.uri.clone()) {
                        out.push(target.clone());
                        queue.push(target);
                    }
                }
            }
            if out.len() > 1000 {
                break;
            }
        }
        out
    }

    /// True when `from` includes `target`, directly or through other includes.
    pub fn includes_transitively(&self, from: &Path, target: &Path) -> bool {
        let mut seen = HashSet::new();
        let mut stack = vec![normalize(from)];
        while let Some(path) = stack.pop() {
            if !seen.insert(path.clone()) || seen.len() > 1000 {
                continue;
            }
            let Some(file) = self.file_by_path(&path) else { continue };
            let Some(dir) = file.dir() else { continue };
            for inc in &file.syms.includes {
                let next = normalize(&dir.join(&inc.path));
                if next == target {
                    return true;
                }
                stack.push(next);
            }
        }
        false
    }

    pub fn project_for(&self, file_path: &Path) -> Option<Arc<Project>> {
        let dir = file_path.parent()?.to_path_buf();
        let config_path = {
            let mut cache = self.project_files.lock().unwrap();
            match cache.get(&dir) {
                Some((at, found)) if at.elapsed() < FILE_LIST_TTL => found.clone(),
                _ => {
                    let found = project::find_project_file(&dir);
                    cache.insert(dir, (Instant::now(), found.clone()));
                    found
                }
            }
        }?;
        let mtime = std::fs::metadata(&config_path).and_then(|m| m.modified()).ok();
        let mut projects = self.projects.lock().unwrap();
        if let Some((cached_mtime, proj)) = projects.get(&config_path) {
            if *cached_mtime == mtime {
                return proj.clone();
            }
        }
        let proj = project::load(&config_path).ok().map(Arc::new);
        projects.insert(config_path, (mtime, proj.clone()));
        proj
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(sl: u32, sc: u32, el: u32, ec: u32, text: &str) -> TextDocumentContentChangeEvent {
        TextDocumentContentChangeEvent {
            range: Some(lsp::Range::new(lsp::Position::new(sl, sc), lsp::Position::new(el, ec))),
            range_length: None,
            text: text.to_string(),
        }
    }

    #[test]
    fn changed_lines_skip_unchanged_lines_between_edits() {
        let old = (0..30).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let mut lines: Vec<String> = old.split('\n').map(String::from).collect();
        lines[3] = "edited".into();
        lines.insert(20, "inserted".into());
        assert_eq!(changed_lines(&old, &lines.join("\n")), Some(vec![3, 20]));
        assert_eq!(changed_lines(&old, &old), None);
    }

    #[test]
    fn finds_the_operator_before_a_receiver() {
        let find = |p: &str| operator_before(p.as_bytes());
        assert_eq!(find("x in S && "), Some(7));
        assert_eq!(find("x in S && !"), Some(7));
        assert_eq!(find("forall x | "), Some(9));
        // no room for `::`, an assignment, and a body that already started
        assert_eq!(find("a|"), None);
        assert_eq!(find("f := "), None);
        assert_eq!(find("forall x :: "), None);
        assert_eq!(find("assert "), None);
    }

    #[test]
    fn finds_open_brackets() {
        assert_eq!(open_brackets(b"(a) && (b[1] ==> {c"), vec![7, 17]);
        assert_eq!(open_brackets(b"(a)"), Vec::<usize>::new());
        assert_eq!(open_brackets(b"|set x | x in s"), vec![0]);
        assert_eq!(open_brackets(b"|s| == |t| && (forall x | x in s"), vec![14]);
        assert_eq!(open_brackets(b"a || b"), Vec::<usize>::new());
    }

    #[test]
    fn typing_view_keeps_binders_on_the_line() {
        let st = State::default();
        let uri = Url::parse("file:///ws/v.dfy").unwrap();
        let clean = "datatype D = A(s: set<int>)\nghost predicate P(d: D)\n{\n  true\n}\n";
        st.put_doc(FileData::new(uri.clone(), Some(1), clean.to_string(), None, None));
        let typed = clean.replace("  true\n", "  (forall x | x in d.s && x.\n");
        let doc = st.put_doc(FileData::new(uri, Some(2), typed.clone(), None, None));
        let offset = typed.find("x.\n").unwrap() + 2;
        let view = doc.typing_view(offset, Some(Access { start: offset - 2, dot: offset - 1 })).unwrap();
        assert!(!view.root().has_error());
        // the binder survives: the line still has its `forall`
        let at = syntax::node_at(view.root(), offset - 2);
        assert!(syntax::ancestors(at).any(|n| n.kind() == "quantifier_expression"));
    }

    #[test]
    fn incremental_edits_match_full_parse() {
        let uri = Url::parse("file:///tmp/x.dfy").unwrap();
        let doc = FileData::new(uri, Some(1), "method A() {}\nmethod B() {}\n".to_string(), None, None);
        let (doc, spans) = apply_changes(
            &doc,
            &[change(0, 7, 0, 8, "Alpha"), change(1, 13, 1, 13, "\nlemma C() {}")],
            2,
            Encoding::Utf16,
        );
        assert_eq!(doc.text, "method Alpha() {}\nmethod B() {}\nlemma C() {}\n");
        let names: Vec<_> = doc.syms.symbols.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "B", "C"]);
        let fresh = syntax::parse(&doc.text, None);
        assert_eq!(doc.tree.root_node().to_sexp(), fresh.root_node().to_sexp());
        assert_eq!(spans[1].line_delta(), 1);
    }

    #[test]
    fn normalize_resolves_dots() {
        assert_eq!(normalize(Path::new("/a/b/../c/./d.dfy")), PathBuf::from("/a/c/d.dfy"));
    }
}
