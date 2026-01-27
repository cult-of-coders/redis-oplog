export default async function transformDoc(validator, doc) {
  try{
    if (validator.transform) return await validator.transform(doc);
  }catch(e){
    throw e;
  }
  return doc;
}
