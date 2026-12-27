package com.delapsalanterna.pyxis.javaanalysis;

import com.google.gson.JsonObject;
import java.nio.file.Path;
import java.util.*;
import org.eclipse.jdt.core.*;
import org.eclipse.jdt.core.dom.*;

/** Plans binding-based symbol and file renames and checks dispatch conflicts. */
final class SourceRename {
  static void plan(
      AnalysisProject project,
      Protocol.Request request,
      String file,
      Map<String, List<Protocol.TextEdit>> edits,
      Map<String, String> moves,
      JsonObject result,
      List<String> conflicts)
      throws Exception {
    String next = request.name();
    if (!SourceChecks.identifier(project, next))
      throw new Protocol.Failure(
          "engine.invalid_name", "Invalid Java identifier", file, request.offset());
    CompilationUnit unit = project.asts.get(file);
    ASTNode selected = NodeFinder.perform(unit, request.offset(), 0);
    IBinding target = AstFacts.binding(selected);
    if (target == null || target.isRecovered())
      throw new Protocol.Failure(
          "engine.binding_required",
          "A resolved source declaration is required",
          file,
          request.offset());
    target = AstFacts.declaration(target);
    if (target instanceof IMethodBinding constructor && constructor.isConstructor())
      target = constructor.getDeclaringClass().getTypeDeclaration();
    final IBinding binding = target;
    Set<String> keys = new HashSet<>(Set.of(target.getKey()));
    List<IMethodBinding> methods = new ArrayList<>();
    boolean declaration =
        project.impact.locations(target.getKey()).stream()
            .anyMatch(location -> location.get("declaration").getAsBoolean());
    if (!declaration)
      throw new Protocol.Failure(
          "engine.source_required", "Binary declarations are read-only", file, request.offset());
    ITypeBinding record =
        target instanceof IVariableBinding variable && variable.isRecordComponent()
            ? AstFacts.ancestor(selected, RecordDeclaration.class).resolveBinding()
            : null;
    if (record != null) {
      for (IVariableBinding field : record.getDeclaredFields())
        if (field.getName().equals(target.getName())) keys.add(field.getKey());
      for (IMethodBinding method : record.getDeclaredMethods())
        if (method.getName().equals(target.getName()) && method.getParameterTypes().length == 0)
          keys.add(method.getKey());
    }
    if (target instanceof IMethodBinding method) {
      List<IMethodBinding> declarations = new ArrayList<>();
      methods.add(method);
      for (CompilationUnit ast : project.asts.values())
        ast.accept(
            new ASTVisitor() {
              @Override
              public boolean visit(MethodDeclaration node) {
                IMethodBinding candidate = node.resolveBinding();
                if (candidate != null) declarations.add(candidate.getMethodDeclaration());
                return true;
              }
            });
      boolean expanded;
      do {
        expanded = false;
        for (IMethodBinding candidate : declarations)
          if (methods.stream().noneMatch(known -> known.isEqualTo(candidate))
              && methods.stream()
                  .anyMatch(known -> candidate.overrides(known) || known.overrides(candidate))) {
            methods.add(candidate);
            expanded = true;
          }
      } while (expanded);
      for (IMethodBinding known : methods) {
        keys.add(known.getKey());
        for (ITypeBinding ancestor : AstFacts.ancestors(known.getDeclaringClass()))
          if (!ancestor.isFromSource())
            for (IMethodBinding external : ancestor.getDeclaredMethods())
              if (known.overrides(external)) conflicts.add("binary_override_contract");
      }
    }
    if (target instanceof IVariableBinding variable && variable.isField())
      for (IVariableBinding field : variable.getDeclaringClass().getDeclaredFields())
        if (field.getName().equals(next) && !field.isEqualTo(variable))
          conflicts.add("field_name_collision");
    if (target instanceof IVariableBinding variable && variable.isField())
      for (CompilationUnit ast : project.asts.values())
        ast.accept(
            new ASTVisitor() {
              @Override
              public boolean visit(VariableDeclarationFragment node) {
                IVariableBinding field = node.resolveBinding();
                if (field != null
                    && field.isField()
                    && field.getName().equals(next)
                    && !field.isEqualTo(variable)
                    && (field.getDeclaringClass().isSubTypeCompatible(variable.getDeclaringClass())
                        || variable
                            .getDeclaringClass()
                            .isSubTypeCompatible(field.getDeclaringClass())))
                  conflicts.add("inherited_field_collision");
                return true;
              }
            });
    if (target instanceof IVariableBinding variable
        && !variable.isField()
        && !variable.isRecordComponent()) {
      ASTNode scope = scope(selected);
      unit.accept(
          new ASTVisitor() {
            @Override
            public boolean visit(SimpleName name) {
              IBinding other = name.resolveBinding();
              if (name.isDeclaration()
                  && other instanceof IVariableBinding local
                  && !local.isField()
                  && !local.isEqualTo(variable)
                  && name.getIdentifier().equals(next)
                  && overlaps(scope, scope(name))) conflicts.add("local_name_collision");
              return true;
            }
          });
    }
    if (record != null)
      for (IVariableBinding field : record.getDeclaredFields())
        if (field.getName().equals(next) && !keys.contains(field.getKey()))
          conflicts.add("record_component_collision");
    for (IMethodBinding method : methods)
      for (IMethodBinding other : method.getDeclaringClass().getDeclaredMethods())
        if (other.getName().equals(next)
            && Arrays.equals(SourceChecks.parameters(method), SourceChecks.parameters(other)))
          conflicts.add("method_signature_collision");
    if (!conflicts.isEmpty()) return;
    final MethodDeclaration localScope = AstFacts.ancestor(selected, MethodDeclaration.class);
    for (var entry : project.asts.entrySet()) {
      List<Protocol.TextEdit> changes = new ArrayList<>();
      String source = project.copies.get(entry.getKey()).getSource();
      entry
          .getValue()
          .accept(
              new ASTVisitor(true) {
                @Override
                public boolean visit(SimpleName name) {
                  IBinding current = AstFacts.binding(name);
                  if (current == null) return true;
                  current = AstFacts.declaration(current);
                  String replacement = null;
                  if (keys.contains(current.getKey())) {
                    replacement = next;
                    if (current instanceof IVariableBinding variable
                        && variable.isField()
                        && !name.isDeclaration()
                        && !AstFacts.qualified(name)
                        && AstFacts.ancestor(name, Javadoc.class) == null)
                      replacement = fieldName(name, variable, next);
                  } else if (binding instanceof IVariableBinding variable
                      && !variable.isField()
                      && !variable.isRecordComponent()
                      && current instanceof IVariableBinding field
                      && field.isField()
                      && name.getIdentifier().equals(next)
                      && AstFacts.ancestor(name, MethodDeclaration.class) == localScope
                      && !AstFacts.qualified(name))
                    replacement = fieldName(name, field, field.getName());
                  if (replacement != null) {
                    var location =
                        ImpactIndex.location(
                            entry.getKey(),
                            project.versions.get(entry.getKey()),
                            name,
                            current,
                            source,
                            project.language);
                    if (location == null) conflicts.add("rename_binding");
                    else
                      changes.add(
                          new Protocol.TextEdit(location.start(), location.end(), replacement));
                  }
                  return true;
                }

                @Override
                public boolean visit(MethodDeclaration node) {
                  if (binding instanceof ITypeBinding type
                      && node.isConstructor()
                      && node.resolveBinding() != null
                      && node.resolveBinding()
                          .getDeclaringClass()
                          .getTypeDeclaration()
                          .isEqualTo(type)) {
                    SimpleName name = node.getName();
                    changes.add(
                        new Protocol.TextEdit(
                            name.getStartPosition(),
                            name.getStartPosition() + name.getLength(),
                            next));
                  }
                  return true;
                }
              });
      if (!changes.isEmpty()) edits.put(entry.getKey(), changes);
      if (target instanceof ITypeBinding type
          && Path.of(entry.getKey()).getFileName().toString().equals(type.getName() + ".java")
          && keys.stream()
              .anyMatch(
                  key ->
                      project.impact.locations(key).stream()
                          .anyMatch(
                              location ->
                                  location.get("declaration").getAsBoolean()
                                      && location
                                          .get("file")
                                          .getAsString()
                                          .equals(entry.getKey())))) {
        String destination = Path.of(entry.getKey()).resolveSibling(next + ".java").toString();
        if (project.resources.containsKey(destination) && !destination.equals(entry.getKey()))
          conflicts.add("type_file_collision");
        else moves.put(entry.getKey(), destination);
      }
    }
    if (!conflicts.isEmpty()) return;
    // A new name can capture an unedited reference or override an unedited descendant.
    Set<String> inspected = new LinkedHashSet<>(edits.keySet());
    if (!(target instanceof IVariableBinding variable
        && !variable.isField()
        && !variable.isRecordComponent()))
      for (var copy : project.copies.entrySet()) {
        String text = copy.getValue().getSource();
        if (text.contains(next) || text.contains("\\u")) inspected.add(copy.getKey());
      }
    var preview = SourceChecks.rebind(project, edits, inspected, moves, null);
    for (var entry : preview.entrySet())
      if (SourceChecks.newErrors(project.asts.get(entry.getKey()), entry.getValue())) {
        conflicts.add("edit_compilation_changed");
        return;
      }
    for (var entry : preview.entrySet()) {
      CompilationUnit before = project.asts.get(entry.getKey()), after = entry.getValue();
      if (target instanceof ITypeBinding type && !type.isTypeVariable()) {
        String binary = type.getBinaryName();
        String renamed = binary.substring(0, binary.length() - type.getName().length()) + next;
        if (!SourceChecks.sameTypeBindings(before, after, binary, renamed)) {
          conflicts.add("rename_binding");
          return;
        }
      } else if (target instanceof IMethodBinding || record != null) {
        if (!SourceChecks.overrides(before, next, keys)
            .equals(SourceChecks.overrides(after, next, Set.of()))) {
          conflicts.add("rename_override");
          return;
        }
        if (!SourceChecks.calls(before, keys, next, List.of())
            .equals(SourceChecks.calls(after, Set.of(), null, List.of()))) {
          conflicts.add("method_binding_changed");
          return;
        }
      }
      if (target instanceof IVariableBinding
          && !fields(before, keys, next).equals(fields(after, Set.of(), null))) {
        conflicts.add("rename_binding");
        return;
      }
    }
    if (target instanceof ITypeBinding type) SourceRefactor.reportTypes(result, type);
  }

  private static List<String> fields(CompilationUnit unit, Set<String> renamed, String name) {
    List<String> uses = new ArrayList<>();
    unit.accept(
        new ASTVisitor() {
          @Override
          public boolean visit(SimpleName node) {
            if (node.resolveBinding() instanceof IVariableBinding variable && variable.isField()) {
              var field = variable.getVariableDeclaration();
              var owner = field.getDeclaringClass();
              uses.add(
                  (owner == null ? "" : owner.getKey())
                      + "|"
                      + (renamed.contains(field.getKey()) ? name : field.getName()));
            }
            return true;
          }
        });
    return uses;
  }

  private static String fieldName(SimpleName name, IVariableBinding field, String next) {
    ITypeBinding owner = field.getDeclaringClass();
    if (Flags.isStatic(field.getModifiers())) return owner.getQualifiedName() + "." + next;
    for (ASTNode node = name.getParent(); node != null; node = node.getParent()) {
      ITypeBinding enclosing =
          node instanceof AbstractTypeDeclaration type
              ? type.resolveBinding()
              : node instanceof AnonymousClassDeclaration anonymous
                  ? anonymous.resolveBinding()
                  : null;
      if (enclosing != null)
        return (enclosing.isSubTypeCompatible(owner) ? "this." : owner.getName() + ".this.") + next;
    }
    throw new IllegalStateException("Field context unavailable");
  }

  private static ASTNode scope(ASTNode name) {
    for (ASTNode node = name.getParent(); node != null; node = node.getParent())
      if (node instanceof Block
          || node instanceof MethodDeclaration
          || node instanceof LambdaExpression
          || node instanceof CatchClause
          || node instanceof ForStatement
          || node instanceof EnhancedForStatement) return node;
    throw new IllegalStateException("Local scope unavailable");
  }

  private static boolean overlaps(ASTNode left, ASTNode right) {
    return left.getStartPosition() < right.getStartPosition() + right.getLength()
        && right.getStartPosition() < left.getStartPosition() + left.getLength();
  }

  private SourceRename() {}
}
