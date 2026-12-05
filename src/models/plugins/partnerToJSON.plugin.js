/* eslint-disable no-param-reassign */
/**
 * Like toJSON, but keeps createdAt/updatedAt: partner screens show when things
 * were submitted, paid and approved. Renames _id to id and drops __v.
 */
const partnerToJSON = (schema) => {
  schema.options.toJSON = {
    ...(schema.options.toJSON || {}),
    transform(doc, ret) {
      ret.id = ret._id.toString();
      delete ret._id;
      delete ret.__v;
      return ret;
    },
  };
};

module.exports = partnerToJSON;
