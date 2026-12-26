package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.*;
import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.compiler.IProblem;
import org.eclipse.jdt.core.dom.*;
import org.eclipse.jdt.core.dom.rewrite.ImportRewrite;
import org.eclipse.jdt.core.search.*;
import org.eclipse.text.edits.*;

/** Builds import edits and explicit choices from the current bound source. */
final class SourceImports {
  // Completion may only insert a single import. Rewriting an existing block can remove a
  // same-named type already in use and repeats JDT's rewrite for every candidate.
  record Insertion(int at, String before, String after, Set<String> taken) {
    Protocol.TextEdit add(String type, String simple, int offset) {
      if (at >= offset || taken.contains(simple)) return null;
      return new Protocol.TextEdit(at, at, before + "import " + type + ";" + after);
    }
  }

  static Insertion insertion(String source, String language) {
    CompilationUnit unit = ImpactIndex.syntax(source, language);
    Set<String> names = new HashSet<>();
    for (Object raw : unit.imports()) {
      ImportDeclaration item = (ImportDeclaration) raw;
      if (!item.isOnDemand())
        names.add(Signature.getSimpleName(item.getName().getFullyQualifiedName()));
    }
    unit.accept(
        new ASTVisitor() {
          @Override
          public void preVisit(ASTNode node) {
            if (node instanceof AbstractTypeDeclaration type)
              names.add(type.getName().getIdentifier());
            if (node instanceof TypeParameter parameter)
              names.add(parameter.getName().getIdentifier());
          }
        });
    String newline = SourceFormat.newline(source);
    if (!unit.imports().isEmpty()) {
      ASTNode first = (ASTNode) unit.imports().get(0);
      return new Insertion(unit.getExtendedStartPosition(first), "", newline, names);
    }
    if (unit.getPackage() != null) {
      int end =
          unit.getExtendedStartPosition(unit.getPackage())
              + unit.getExtendedLength(unit.getPackage());
      return new Insertion(end, newline + newline, newline, names);
    }
    int start =
        unit.types().isEmpty()
            ? source.length()
            : ((ASTNode) unit.types().get(0)).getStartPosition();
    return new Insertion(start, "", newline + newline, names);
  }

  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      JsonObject result,
      List<String> conflicts)
      throws Exception {
    CompilationUnit original = project.asts.get(file);
    String source = project.copies.get(file).getSource(), updated = source;
    CompilationUnit ast = original;
    boolean single = request.purpose().equals("quickImport");
    if (!request.purpose().equals("unusedImports")) {
      Set<String> missing = missingTypes(original, single ? request.offset() : null);
      if (single && missing.isEmpty()) {
        conflicts.add("no_import_at_cursor");
        return;
      }
      if (!missing.isEmpty()) {
        ImportRewrite rewrite = ImportRewrite.create(original, true);
        rewrite.setImportOrder(new String[] {"java", "javax", "org", "com"});
        rewrite.setOnDemandImportThreshold(99);
        List<Protocol.ImportChoice> choices = new ArrayList<>();
        String pkg =
            original.getPackage() == null
                ? ""
                : original.getPackage().getName().getFullyQualifiedName();
        for (String simple : missing) {
          List<String> resolved = candidates(project, simple, pkg);
          String selected = request.choices() == null ? null : request.choices().get(simple);
          if (resolved.size() == 1) selected = resolved.get(0);
          if (selected == null) {
            choices.add(new Protocol.ImportChoice(simple, resolved));
            continue;
          }
          if (!resolved.contains(selected))
            throw new Protocol.Failure(
                "engine.import_choice", "Import choice is outside candidates", file, null);
          if (!rewrite.addImport(selected).equals(simple)) {
            conflicts.add("import_name_conflict");
            return;
          }
        }
        if (!choices.isEmpty()) {
          result.add("choices", Protocol.JSON.toJsonTree(choices));
          return;
        }
        var additions = ranges(rewrite.rewriteImports(null));
        additions.sort(Comparator.comparingInt(Protocol.TextEdit::from));
        updated = EditorQueries.apply(source, additions);
        ast = SourceChecks.preview(project, file, updated);
      }
    }
    if (!single) {
      String cleaned = cleanup(ast, updated);
      if (!cleaned.equals(updated)) {
        updated = cleaned;
        ast = SourceChecks.preview(project, file, updated);
      }
    }
    if (updated.equals(source)) return;
    if (SourceChecks.newErrors(original, ast)) conflicts.add("edit_compilation_changed");
    else if (!SourceChecks.comments(original, source).equals(SourceChecks.comments(ast, updated)))
      conflicts.add("edit_comments_changed");
    else edits.put(file, new ArrayList<>(List.of(SourceChecks.difference(source, updated))));
  }

  // Rebuilding from simple type names loses imports used by qualified members such as Map.Entry,
  // static references, and comments. Let the compiler establish which imports are unused.
  private static String cleanup(CompilationUnit ast, String text) {
    List<Protocol.TextEdit> edits = new ArrayList<>();
    Set<ImportDeclaration> removed = new HashSet<>();
    for (IProblem problem : ast.getProblems()) {
      if (problem.getID() != IProblem.UnusedImport && problem.getID() != IProblem.DuplicateImport)
        continue;
      ImportDeclaration item =
          AstFacts.ancestor(
              NodeFinder.perform(ast, problem.getSourceStart(), 1), ImportDeclaration.class);
      if (item == null || !removed.add(item)) continue;
      int from = item.getStartPosition(), to = from + item.getLength();
      int begin = from, end = to;
      while (begin > 0 && horizontal(text.charAt(begin - 1))) begin--;
      while (end < text.length() && horizontal(text.charAt(end))) end++;
      if ((begin == 0 || newline(text.charAt(begin - 1)))
          && (end == text.length() || newline(text.charAt(end)))) {
        from = begin;
        to = end == text.length() ? end : end + (text.startsWith("\r\n", end) ? 2 : 1);
      }
      edits.add(new Protocol.TextEdit(from, to, ""));
    }
    edits.sort(Comparator.comparingInt(Protocol.TextEdit::from));
    return EditorQueries.apply(text, edits);
  }

  private static boolean horizontal(char c) {
    return c == ' ' || c == '\t';
  }

  private static boolean newline(char c) {
    return c == '\n' || c == '\r';
  }

  static Set<String> missingTypes(CompilationUnit ast, Integer offset) {
    Set<String> names = new TreeSet<>();
    for (IProblem problem : ast.getProblems()) {
      int start = problem.getSourceStart(), end = problem.getSourceEnd() + 1;
      if (start < 0 || end <= start || offset != null && (offset < start || offset > end)) continue;
      int id = problem.getID();
      if (id != IProblem.UndefinedType
          && id != IProblem.UndefinedName
          && id != IProblem.UnresolvedVariable) continue;
      ASTNode node = NodeFinder.perform(ast, start, 1);
      if (!(node instanceof SimpleName name) || AstFacts.qualified(name)) continue;
      if (id != IProblem.UndefinedType
          && (!(name.getParent() instanceof MethodInvocation call && call.getExpression() == name
                  || name.getParent() instanceof QualifiedName access
                      && access.getQualifier() == name)
              || !Character.isUpperCase(name.getIdentifier().codePointAt(0)))) continue;
      names.add(name.getIdentifier());
    }
    return names;
  }

  private static List<String> candidates(AnalysisProject project, String simple, String pkg)
      throws Exception {
    Set<String> candidates = new TreeSet<>();
    new SearchEngine(project.owner)
        .searchAllTypeNames(
            null,
            SearchPattern.R_EXACT_MATCH,
            simple.toCharArray(),
            SearchPattern.R_EXACT_MATCH,
            IJavaSearchConstants.TYPE,
            SearchEngine.createJavaSearchScope(new IJavaElement[] {project.javaProject}),
            new TypeNameMatchRequestor() {
              @Override
              public void acceptTypeNameMatch(TypeNameMatch match) {
                if (match.getAccessibility() == IAccessRule.K_NON_ACCESSIBLE
                    || Flags.isPrivate(match.getModifiers())) return;
                if (!Flags.isPublic(match.getModifiers()) && !match.getPackageName().equals(pkg))
                  return;
                if (!match.getPackageName().isEmpty())
                  candidates.add(match.getFullyQualifiedName());
              }
            },
            IJavaSearchConstants.WAIT_UNTIL_READY_TO_SEARCH,
            null);
    return List.copyOf(candidates);
  }

  static List<Protocol.TextEdit> ranges(TextEdit change) {
    List<Protocol.TextEdit> ranges = new ArrayList<>();
    change.accept(
        new TextEditVisitor() {
          @Override
          public boolean visit(InsertEdit edit) {
            ranges.add(new Protocol.TextEdit(edit.getOffset(), edit.getOffset(), edit.getText()));
            return true;
          }

          @Override
          public boolean visit(ReplaceEdit edit) {
            ranges.add(
                new Protocol.TextEdit(edit.getOffset(), edit.getExclusiveEnd(), edit.getText()));
            return true;
          }

          @Override
          public boolean visit(DeleteEdit edit) {
            ranges.add(new Protocol.TextEdit(edit.getOffset(), edit.getExclusiveEnd(), ""));
            return true;
          }
        });
    return ranges;
  }

  private SourceImports() {}
}
