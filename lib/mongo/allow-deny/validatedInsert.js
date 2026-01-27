import {Meteor} from "meteor/meteor";
import {_} from "meteor/underscore";
import docToValidate from "./docToValidate";

export default async function validatedInsert(userId, doc, generatedId) {
    // call user validators.

    // Any deny returns true means denied.
    for (const validator of this._validators.insert.deny) {
        const newDoc = await docToValidate(validator, doc, generatedId);
        if (await validator(userId, newDoc)) {
            throw new Meteor.Error(403, "Access denied");
        }
    }

    // Any allow returns true means proceed. Throw error if they all fail.
    let result = false;
    for (const validator of this._validators.insert.allow) {
        const newDoc = await docToValidate(validator, doc, generatedId);
        const valid = await validator(userId, newDoc);
        result = result || valid;
    }
    if (!result) throw new Meteor.Error(403, "Access denied");

    // If we generated an ID above, insert it now: after the validation, but
    // before actually inserting.
    if (generatedId !== null) doc._id = generatedId;

    await this.insertAsync(doc, {optimistic: true});
}
