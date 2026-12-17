const fs = require('fs');
const { validationResult } = require('express-validator');

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    // Clean up uploaded files if validation fails
    if (req.file && req.file.path) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
    }
    if (req.files && Array.isArray(req.files)) {
      req.files.forEach((f) => {
        try { fs.unlinkSync(f.path); } catch (e) {}
      });
    }

    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: errors.array()[0].msg,
        details: errors.array(),
      },
    });
  }
  next();
}

const DANGEROUS_HTML_PATTERN = /<\s*script\b|<\s*\/\s*script\s*>|javascript\s*:|on(?:error|load|click|mouseover|focus)\s*=/i;

function rejectXss(fieldName = 'Input') {
  return (value) => {
    if (typeof value === 'string' && DANGEROUS_HTML_PATTERN.test(value)) {
      throw new Error(`${fieldName} contains potentially unsafe HTML or script content`);
    }
    return true;
  };
}

module.exports = validate;
module.exports.rejectXss = rejectXss;
