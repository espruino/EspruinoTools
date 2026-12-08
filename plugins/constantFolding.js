/**
 Copyright 2026 Gordon Williams (gw@pur3.co.uk) and NopeCharon

 This Source Code is subject to the terms of the Mozilla Public
 License, v2.0. If a copy of the MPL was not distributed with this
 file, You can obtain one at http://mozilla.org/MPL/2.0/.

 ---------------------------------------------------------------
Replace uses of private constants like:

```
var C = { MY : 0x001, PRIVATE : "x" };
... C.MY ...
```

with the values themselves (`... (0x001) ...`). Closure Compiler won't always
do this itself in SIMPLE mode (https://github.com/espruino/EspruinoDocs/issues/509),
in which case the whole object and every property name ends up using RAM on the device.

Only objects declared at the top level whose values are all numbers, strings,
booleans or null are inlined, and only if the object is *only* ever read as
`C.NAME`. If it's changed, passed anywhere, accessed as `C[x]` or there's
anything else called `C` (eg. a function argument) it's left alone. It's also
left alone if inlining would make the code bigger.

If `C.NAME` is used but not defined, `warn(message)` is called and `C` is left
alone (it's probably a typo). Returns the new code.

------------------------------------------------------------------

Based on https://github.com/espruino/EspruinoDocs/pull/784
**/
"use strict";
(function(){
  if (typeof acorn == "undefined") {
    console.log("constantFolding: needs acorn, disabling.");
    return;
  }

  function init() {
    Espruino.Core.Config.add("CONSTANTFOLDING", {
      section : "Minification",
      name : "Constant Folding",
      descriptionHTML : 'Inline constants that have been defined as `C = { SOMETHING : 42 };` where is can be done without increasing code size.',
      type : "boolean",
      defaultValue : true
    });


    // When code is sent to Espruino, search it for compiled js/inline c
    Espruino.addProcessor("transformForEspruino", function(code, callback) {
      if (Espruino.Config.CONSTANTFOLDING)
        code = constantFold(code, "");
      callback(code);
    });
    // When a module is sent to Espruino...
    Espruino.addProcessor("transformModuleForEspruino", function(module, callback) {
      if (Espruino.Config.CONSTANTFOLDING)
        module.code = constantFold(module.code, " in "+module.name);
      callback(module);
    });
  }

  /** Given a string containing code, this parses it using acorn
   * then folds constants
   */
  function constantFold(js, description) {
    var warn = function(txt) {
      console.log("constantFolding: "+txt+description);
    };
    var ast;
    try {
      ast = acorn.parse(js, { ecmaVersion : 2020 });
    } catch (e) {
      warn("Can't parse code, so not inlining constants: "+e.message);
      return js;
    }
    // is node a literal, or something like -1/!0?
    function isConstant(node) {
      if (node.type=="UnaryExpression" && ["-","+","!","~"].includes(node.operator))
        return isConstant(node.argument);
      return node.type=="Literal" && !node.regex; // a RegExp is an object
    }
    // is member (C.NAME) being written to rather than read?
    function isWrite(member, parent, grandparent) {
      switch (parent.type) {
        case "AssignmentExpression":
        case "AssignmentPattern":
        case "ForInStatement":
        case "ForOfStatement": return parent.left==member;
        case "UpdateExpression":
        case "ArrayPattern":
        case "RestElement": return true;
        case "UnaryExpression": return parent.operator=="delete";
        case "Property": return grandparent.type=="ObjectPattern"; // ({a:C.NAME} = ...)
      }
      return false;
    }

    // Find candidate objects
    var constants = Object.create(null);
    ast.body.forEach(function(statement) {
      if (statement.type!="VariableDeclaration") return;
      statement.declarations.forEach(function(decl) {
        if (decl.id.type!="Identifier" || !decl.init || decl.init.type!="ObjectExpression")
          return;
        var values = Object.create(null);
        var allConstant = decl.init.properties.every(function(p) {
          if (p.type!="Property" || p.kind!="init" || p.computed || p.method || p.shorthand ||
              !isConstant(p.value)) return false;
          var key = (p.key.type=="Identifier") ? p.key.name : String(p.key.value);
          values[key] = js.substring(p.value.start, p.value.end);
          return key!="__proto__"; // sets the prototype rather than a property
        });
        if (allConstant)
          constants[decl.id.name] = { decl : decl, values : values, uses : [], unknown : [] };
      });
    });

    // Check every identifier with the same name as a candidate. This doesn't
    // recurse, as deeply nested code (eg. long `a+b+c+...`) could overflow the stack
    var parents = new Map(); // node -> parent node
    var unsafe = false; // `with` or `eval` could access anything
    var nodes = [ast];
    while (nodes.length) {
      var node = nodes.pop();
      var parent = parents.get(node);
      if (node.type=="WithStatement" || (node.type=="Identifier" && node.name=="eval"))
        unsafe = true;
      var candidate = (node.type=="Identifier") ? constants[node.name] : undefined;
      if (candidate) {
        if ((parent.type=="MemberExpression" && parent.property==node && !parent.computed) ||
            ((parent.type=="Property" || parent.type=="MethodDefinition") &&
              parent.key==node && !parent.computed && !parent.shorthand) ||
            (parent.label==node) ||
            (parent==candidate.decl && parent.id==node)) {
          // not a use of the variable - just something with the same name
        } else if (parent.type=="MemberExpression" && parent.object==node && !parent.computed &&
                  !isWrite(parent, parents.get(parent), parents.get(parents.get(parent)))) {
          if (parent.property.name in candidate.values) candidate.uses.push(parent);
          else candidate.unknown.push(parent.property.name);
        } else {
          constants[node.name] = undefined; // used some other way - leave it alone
        }
      }
      Object.keys(node).forEach(function(key) {
        [].concat(node[key]).forEach(function(child) {
          if (child && typeof child.type=="string") {
            parents.set(child, node);
            nodes.push(child);
          }
        });
      });
    }
    if (unsafe) return js;

    // Now replace C.NAME with the value
    var replacements = [];
    for (var name in constants) {
      var c = constants[name];
      if (!c) continue;
      if (c.unknown.length) {
        warn(c.unknown.map(function(key) {
          return name+"."+key+" is used but "+name+" doesn't define "+key;
        }).join("\n")+"\nNot inlining "+name);
        continue;
      }
      // don't inline if it'd make the code bigger (eg. a long string used many times)
      var sizeBefore = 0, sizeAfter = 0;
      for (var key in c.values)
        sizeBefore += key.length + c.values[key].length + 2; // `KEY:value,`
      c.uses.forEach(function(member) {
        sizeBefore += member.property.name.length + 2; // `c.KEY` once minified
        sizeAfter += c.values[member.property.name].length;
      });
      if (sizeAfter > sizeBefore) continue;
      c.uses.forEach(function(member) {
        // add brackets so `-1` or `C.MY.toString()` can't create invalid code
        replacements.push({ start : member.start, end : member.end,
                            text : "("+c.values[member.property.name]+")" });
      });
    }
    replacements.sort(function(a,b) { return b.start-a.start; }).forEach(function(r) {
      js = js.substr(0, r.start) + r.text + js.substr(r.end);
    });
    return js;
  };

  Espruino.Plugins.ConstantFolding = {
    init : init,
    constantFold : constantFold
  };
}());
