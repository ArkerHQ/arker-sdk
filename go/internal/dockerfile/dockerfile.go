// Package dockerfile reads the Dockerfile and .dockerignore text that an SDK
// build applies to a VM. tests/dockerfile-cases.json is the definition every
// SDK shares.
package dockerfile

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Step is one instruction after FROM.
//
// Args are its words. RUN, ENTRYPOINT and CMD have one, a shell command line.
// ENV, ARG and LABEL have NAME=value pairs, and an ARG with no default is a
// bare NAME. In the value of an ENV or ARG, ${NAME...} expands and $$ is a
// literal dollar.
type Step struct {
	Instruction string
	Args        []string
	Chown       string // COPY --chown
	Checksum    string // ADD --checksum
}

const supported = "ADD, ARG, CMD, COPY, ENTRYPOINT, ENV, EXPOSE, FROM, LABEL, RUN, SHELL, USER, WORKDIR"

// required names what an instruction cannot be written without.
var required = map[string]string{
	"FROM": "an image reference", "RUN": "a command", "WORKDIR": "a directory", "USER": "a username",
	"EXPOSE": "a port", "ARG": "a name", "ENV": "at least one key", "LABEL": "at least one key",
}

// pairs is what each NAME=value instruction takes. ENV and ARG become `export
// NAME=value`, which cannot quote the name: one like `a;id;b` would run.
var pairs = map[string]*regexp.Regexp{
	"ENV":   regexp.MustCompile(`^[A-Za-z_]\w*=`),
	"ARG":   regexp.MustCompile(`^[A-Za-z_]\w*(=|$)`),
	"LABEL": regexp.MustCompile(`^[^=]+=`),
}

// Parse returns the image FROM names and the steps to apply to it, or why the
// SDK does not build this Dockerfile.
func Parse(text string) (image string, steps []Step, err error) {
	text = strings.TrimPrefix(text, "\uFEFF")
	lex := newLexer(text)
	var shell []string
	for _, line := range lex.instructions(text) {
		name, arg := cutSpace(line)
		name = strings.ToUpper(name)
		if need := required[name]; need != "" && arg == "" {
			return "", nil, fmt.Errorf("%s requires %s", name, need)
		}
		step := Step{Instruction: name, Args: []string{arg}}
		switch name {
		case "FROM":
			if image != "" {
				return "", nil, errors.New("multi-stage dockerfiles are not supported (found more than one FROM): " +
					"flatten to a single stage, or fork from an already-built image reference")
			}
			_, arg, err = lex.flags(arg, name)
			words := strings.Fields(arg)
			if err == nil && len(words) != 1 && (len(words) != 3 || !strings.EqualFold(words[1], "as")) {
				return "", nil, errors.New("FROM requires an image reference, with nothing after it but `AS <name>`")
			}
			if err != nil {
				return "", nil, fmt.Errorf("%s %w", name, err)
			}
			if image = words[0]; strings.Contains(image, "$") {
				return "", nil, fmt.Errorf("FROM referencing a build ARG (`%s`) is not supported: give a literal "+
					"base image reference, for example `FROM ubuntu:24.04`", image)
			}
			continue
		case "SHELL":
			if shell = execForm(arg); len(shell) == 0 {
				return "", nil, errors.New("SHELL must be given in exec form with at least one element, " +
					"for example `SHELL [\"/bin/bash\", \"-c\"]`")
			}
			continue
		case "RUN", "ENTRYPOINT", "CMD":
			if argv := execForm(arg); argv != nil {
				step.Args[0] = Quote(argv...)
			} else if name == "RUN" && lex.heredoc(arg) {
				err = errHeredoc
			} else if shell != nil {
				step.Args[0] = Quote(slices.Concat(shell, step.Args)...)
			}
		case "COPY", "ADD":
			err = step.readTransfer(lex, arg)
		case "ENV", "LABEL", "ARG":
			if strings.TrimSpace(lex.word.ReplaceAllString(arg, "")) != "" {
				err = errUnparseable
				break
			}
			step.Args = lex.word.FindAllString(arg, -1)
			// In the older form, `ENV NAME a value`, the rest is the value.
			if key, value := cutSpace(arg); name != "ARG" && value != "" && !strings.Contains(step.Args[0], "=") {
				step.Args = []string{key + "=" + value}
			}
			for i, pair := range step.Args {
				if step.Args[i], err = lex.unquote(pair, name); err != nil {
					break
				}
				if !pairs[name].MatchString(step.Args[i]) {
					key, _, _ := strings.Cut(pair, "=") // the value may be a secret
					err = fmt.Errorf("%s is not NAME=value with a valid environment variable name (letters, digits "+
						"and underscore, not starting with a digit)", key)
					break
				}
			}
		case "WORKDIR", "USER":
			step.Args[0], err = lex.unquote(arg, name)
		case "EXPOSE":
		default:
			return "", nil, fmt.Errorf("`%s` is not supported; supported directives are %s (single-stage only)", name, supported)
		}
		if err != nil {
			return "", nil, fmt.Errorf("%s %w", name, err)
		}
		steps = append(steps, step)
	}
	if image == "" {
		return "", nil, errors.New("dockerfile has no FROM instruction")
	}
	return image, steps, nil
}

var (
	errUnparseable = errors.New("is not parseable: a quote or `${` is not closed, `${...}` holds a quoted `}` or is not a " +
		"substitution Docker supports, or nothing follows an escape character")
	errHeredoc = errors.New("with a heredoc (`<<EOF`) is not supported: join the lines with `&&`, or COPY a file")
)

// readTransfer reads `[--flag=value]... <source>... <dest>`, or the words as a
// JSON array.
func (s *Step) readTransfer(lex lexer, arg string) error {
	flags, words, err := lex.flags(arg, s.Instruction)
	if err != nil {
		return err
	}
	if lex.heredoc(words) {
		return errHeredoc
	}
	if s.Args = execForm(words); s.Args == nil {
		for _, word := range strings.Fields(words) {
			if word, err = lex.unquote(word, s.Instruction); err != nil {
				return err
			}
			s.Args = append(s.Args, word)
		}
	}
	if s.Instruction == "ADD" {
		sum, given := flags["--checksum"]
		if s.Checksum = sum; given && !checksum.MatchString(sum) {
			return fmt.Errorf("--checksum must be <algorithm>:<hex> with sha256, sha384 or sha512, got `%s`", sum)
		}
		if len(s.Args) != 2 || !strings.HasPrefix(s.Args[0], "http://") && !strings.HasPrefix(s.Args[0], "https://") {
			return fmt.Errorf("%s is not supported: only `ADD <url> <dest>` is, with a single URL source. Use COPY "+
				"for local files; ADD would extract a local archive, which is not implemented", arg)
		}
		return nil
	}
	s.Chown = flags["--chown"]
	if stage, ok := flags["--from"]; ok {
		return fmt.Errorf("--from=%s is not supported: cross-stage copies need multi-stage builds", stage)
	}
	if len(s.Args) < 2 {
		return fmt.Errorf("requires at least one source and a destination, got: %s", arg)
	}
	return nil
}

// execForm returns the argv of `["program", "arg"]`, or nil for shell form.
func execForm(arg string) (argv []string) {
	var items []any // []string would take a null as ""
	if !strings.HasPrefix(arg, "[") || json.Unmarshal([]byte(arg), &items) != nil {
		return nil
	}
	argv = []string{}
	for _, item := range items {
		text, ok := item.(string)
		if !ok {
			return nil
		}
		argv = append(argv, text)
	}
	return argv
}

// cutSpace splits off the first word.
func cutSpace(s string) (word, rest string) {
	if i := strings.IndexFunc(s, unicode.IsSpace); i >= 0 {
		return s[:i], strings.TrimSpace(s[i:])
	}
	return s, ""
}

// lexer reads quotes and continued lines with the file's escape character.
type lexer struct {
	continuation, word, quoted, part *regexp.Regexp
	escape                           string
}

var (
	escapeDirective = regexp.MustCompile("(?i)^([ \t]*#[ \t]*(syntax|check)[ \t]*=.*\n)*[ \t]*#[ \t]*escape[ \t]*=[ \t]*([\\\\`])[ \t\r]*\n")
	checksum        = regexp.MustCompile(`^sha(256|384|512):[0-9a-fA-F]+$`)
	heredoc         = regexp.MustCompile(`(^|\s)\d*<<-?\s*[^<\s]`)
)

func newLexer(text string) lexer {
	escape := `\`
	if match := escapeDirective.FindStringSubmatch(text); match != nil {
		escape = match[3]
	}
	compile := func(pattern string) *regexp.Regexp {
		return regexp.MustCompile(strings.ReplaceAll(pattern, "ESC", regexp.QuoteMeta(escape)))
	}
	const quoted = `'[^']*'|"([^"ESC]|ESC.)*"|ESC.`
	// What a $ can start; any other, as in $(id), is literal. A shell sets the
	// ones in the third group, such as $$ and $1, and Docker leaves them empty.
	const dollar = `(\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))|(\$\{[A-Za-z_]\w*(?::?[-+?]|[#%/]))|(\$(?:\d+|[@*#?$!-]))`
	return lexer{
		// A doubled escape character does not continue the line.
		continuation: compile(`(?m)(^|[^ESC])ESC[ \t\r]*\n`),
		word:         compile(`([^'"\sESC]|` + quoted + `)+`),
		quoted:       compile(quoted),
		part:         compile(`(?s)^(?:` + dollar + `|\$\{|ESC.|[^$'"}ESC]+|.)`),
		escape:       escape,
	}
}

// instructions joins continued lines, after dropping the blank and comment
// lines that may stand between them.
func (l lexer) instructions(text string) (found []string) {
	lines := slices.DeleteFunc(strings.Split(text, "\n"), func(line string) bool {
		line = strings.TrimSpace(line)
		return line == "" || line[0] == '#'
	})
	joined := l.continuation.ReplaceAllString(strings.Join(lines, "\n")+"\n", "$1")
	for _, line := range strings.Split(joined, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			found = append(found, line)
		}
	}
	return found
}

// flags peels leading `--name=value` words off.
func (l lexer) flags(arg, instruction string) (flags map[string]string, rest string, err error) {
	flags = map[string]string{}
	for strings.HasPrefix(arg, "--") {
		var flag string
		flag, arg = cutSpace(arg)
		if flag, err = l.unquote(flag, instruction); err != nil {
			return nil, "", err
		}
		name, value, _ := strings.Cut(flag, "=")
		flags[name] = value
	}
	return flags, arg, nil
}

func (l lexer) heredoc(arg string) bool {
	return heredoc.MatchString(l.quoted.ReplaceAllString(arg, "x"))
}

// unquote returns the value Docker's shell lexer reads, in the form Step gives.
func (l lexer) unquote(text, instruction string) (string, error) {
	expands := instruction == "ENV" || instruction == "ARG"
	var value strings.Builder
	var inside []string // the open `"` and `${`
	for text != "" {
		match := l.part.FindStringSubmatch(text)
		part, name, open, unset := match[0], match[1], match[2], match[3]
		text = text[len(part):]
		last := ""
		if len(inside) > 0 {
			last = inside[len(inside)-1]
		}
		switch {
		case part == `"` && last == `"`:
			inside = inside[:len(inside)-1]
		case part == `"`:
			inside = append(inside, part)
		case part == "}" && last == "${":
			inside = inside[:len(inside)-1]
			value.WriteString(part)
		case name != "" && expands:
			value.WriteString("${" + strings.Trim(part, "${}") + "}")
		case name != "":
			value.WriteString(part)
		case open != "":
			inside = append(inside, "${")
			value.WriteString(part)
		case unset != "":
		default:
			bad := part == "${"
			if part == "'" && last != `"` {
				var closed bool
				part, text, closed = strings.Cut(text, "'")
				bad = !closed
			} else if after, escaped := strings.CutPrefix(part, l.escape); escaped &&
				(last != `"` || after == `"` || after == "$" || after == l.escape) {
				part, bad = after, after == ""
			}
			if bad || strings.Contains(part, "}") && slices.Contains(inside, "${") {
				return "", errUnparseable
			}
			if expands {
				part = strings.ReplaceAll(part, "$", "$$")
			}
			value.WriteString(part)
		}
	}
	if len(inside) > 0 {
		return "", errUnparseable
	}
	return value.String(), nil
}

var special = regexp.MustCompile(`[^\w@%+=:,./-]`)

// Quote joins words into one shell command line, quoting those that need it.
func Quote(words ...string) string {
	line := slices.Clone(words)
	for i, word := range words {
		if word == "" || special.MatchString(word) {
			line[i] = "'" + strings.ReplaceAll(word, "'", `'"'"'`) + "'"
		}
	}
	return strings.Join(line, " ")
}

var wildcards = strings.NewReplacer(`\*\*/`, `(?:.*/)?`, `\*\*`, `.*`, `\*`, `[^/]*`, `\?`, `[^/]`)

// Ignore reads .dockerignore text into a test of a path relative to the build
// context. The last line that matches decides.
func Ignore(text string) func(path string) bool {
	type rule struct {
		pattern *regexp.Regexp
		keep    bool
	}
	var rules []rule
	for _, line := range strings.Split(strings.ToValidUTF8(text, "\uFFFD"), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "#") {
			continue
		}
		line, keep := strings.CutPrefix(line, "!")
		if line = strings.Trim(strings.TrimSpace(line), "/"); line == "" {
			continue
		}
		// Naming a directory covers everything under it.
		pattern := "^" + wildcards.Replace(regexp.QuoteMeta(line)) + "(?:/.*)?$"
		rules = append(rules, rule{regexp.MustCompile(pattern), keep})
	}
	return func(path string) bool {
		if path == "." {
			return false // `*` means everything in the context, not the context
		}
		ignored := false
		for _, rule := range rules {
			if rule.pattern.MatchString(path) {
				ignored = !rule.keep
			}
		}
		return ignored
	}
}
